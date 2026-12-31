import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { globalConfigDir, updateGlobalConfig } from "@claudexor/config";
import { createAccountEvidence, QuotaRegistry } from "@claudexor/daemon";
import { createFakeHarness } from "@claudexor/harness-fake";
import {
  ControlHarnessAccountModelsResponse,
  GlobalConfig,
  type CredentialProfile,
} from "@claudexor/schema";
import { noProjectRepoRoot } from "@claudexor/util";
import { accountPolicyLines } from "./account-routing-read.js";
import { accountPoolsProjection } from "./accounts-projection.js";
import { controlServices } from "./control-services.js";
import { memoryEventLedger } from "./test-support/memory-event-ledger.js";

const ready = ({ profile_id, harness_id }: CredentialProfile) =>
  ({
    profile_id,
    harness_id,
    availability: "available",
    verification: "passed",
    verification_source: "local_store",
    last_verified_at: null,
  }) as const;

vi.mock("./registry.js", async (load) => {
  const real = await load<typeof import("./registry.js")>();
  return {
    ...real,
    harnessAccountModels: (input: Parameters<typeof real.harnessAccountModels>[0]) =>
      real.harnessAccountModels({
        ...input,
        registry: new Map([
          [
            "codex",
            {
              ...createFakeHarness("fake-success"),
              id: "codex",
              probeCredentialProfile: async (profile) => ready(profile),
              models: async () => [
                { id: "fixture", label: null, context_window: null, routes: null },
              ],
            },
          ],
        ]),
      }),
  };
});

it("discloses a disabled reserve source and shows shared vendor blocks on enabled catalogs", async () => {
  const accounts = createAccountEvidence();
  const now = new Date().toISOString();
  const registry = new QuotaRegistry(memoryEventLedger(now));
  const accountFacts = ["work", "copy"].map((profile_id) => ({
    harness_id: "codex",
    profile_id,
    shared_key: "confirmed",
  }));
  vi.spyOn(registry, "readAccountPolicyFacts").mockReturnValue(accountFacts);
  const config = GlobalConfig.parse({
    credential_profiles: ["work", "copy", "other"].map((id) => ({
      profile_id: id,
      display_name: id,
      harness_id: "codex",
      credential_kind: "config_dir_login",
      isolation_locator: join(globalConfigDir(), "profiles", id),
    })),
    harnesses: {
      codex: {
        profile_policy: { accounts: { copy: { role: "manual", weekly_keep_percent: 20 } } },
      },
    },
  });
  updateGlobalConfig(() => config);
  registry.upsert({
    subject: {
      harness: "codex",
      subject_id: "copy",
      credential_route: "vendor_native",
      plan_label: null,
    },
    source: "codex_app_server",
    observed_at: now,
    freshness: "fresh",
    constraints: [
      {
        id: "week",
        label: "Weekly",
        used_ratio: 1,
        window_seconds: 604800,
        resets_at: new Date(Date.now() + 86400000).toISOString(),
        cooldown_until: null,
      },
    ],
  });
  const services = controlServices(
    undefined as never,
    undefined as never,
    undefined as never,
    {} as never,
    {} as never,
    undefined as never,
    undefined as never,
    undefined as never,
    () => registry,
    accounts,
    () => [],
  );
  const catalog = async () =>
    ControlHarnessAccountModelsResponse.parse(
      await services.harnessModels({
        harnessId: "codex",
        view: "accounts",
        credentialProfileId: "work",
      }),
    ).accounts[0];
  expect(await catalog()).toMatchObject({
    availability: "unavailable",
    problem: { code: "subscription_window_exhausted" },
    catalog: { credentialProfileId: "work" },
  });
  config.credential_profiles[1]!.enabled = false;
  updateGlobalConfig(() => config);
  expect(await catalog()).toMatchObject({ availability: "available" });
  const pools = await accountPoolsProjection(
    noProjectRepoRoot(),
    accounts,
    registry.readAdmission().snapshots,
    {
      statuses: [],
      accountFacts,
      profiles: config.credential_profiles.map((profile) => ({ profile, status: ready(profile) })),
    },
  );
  const pool = pools.find((p) => p.harness_id === "codex")!;
  expect(pool.next_up).toEqual({ kind: "profile", profileId: "other" });
  expect(pool.policy!.accounts).toMatchObject([
    { profile_id: "work", role: "auto", weekly_keep_percent: 20, shared_with: ["copy"] },
    { profile_id: "other", weekly_keep_percent: 0, shared_with: [] },
  ]);
  expect(accountPolicyLines(pools, "codex", "work").join(" ")).toMatch(/copy.*20%/);
});
