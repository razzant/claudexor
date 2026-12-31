/**
 * `accountPools[].order` (INV-135) is the order `next_up` was picked by, on every
 * harness. How the order reaches a client: account-routing-read.test.ts.
 */
import { expect, it } from "vitest";
import { updateGlobalConfig } from "@claudexor/config";
import { createAccountEvidence } from "@claudexor/daemon";
import {
  CredentialProfile,
  GlobalConfig,
  QUOTA_SOURCE_TRAITS,
  type ControlPoolNextUp,
  type CredentialProfileStatus,
  type QuotaSnapshot,
  type QuotaSource,
} from "@claudexor/schema";
import { noProjectRepoRoot } from "@claudexor/util";
import { accountPoolsProjection } from "./accounts-projection.js";
import { buildRegistry } from "./registry.js";

const DAY = 86_400_000;
const now = Date.now();
/** The account with the most room left, and the one whose week ends first. */
const ACCOUNTS = [
  { id: "roomy", used_ratio: 0.1, resetsAt: now + 6 * DAY },
  { id: "ending", used_ratio: 0.6, resetsAt: now + DAY },
];
const PICKED_BY = { default: "roomy", weekly_reset_first: "ending" };

function fixtures(harnesses: string[]) {
  return harnesses.flatMap((harness_id) =>
    ACCOUNTS.map((account) => {
      const profile = CredentialProfile.parse({
        profile_id: account.id,
        harness_id,
        display_name: account.id,
        credential_kind: "config_dir_login",
        isolation_locator: `/tmp/claudexor-test/${harness_id}-${account.id}`,
      });
      const status: CredentialProfileStatus = {
        harness_id,
        profile_id: account.id,
        availability: "available",
        verification: "passed",
        verification_source: "local_store",
        detail: "fixture",
        last_verified_at: null,
      };
      const poll = Object.entries(QUOTA_SOURCE_TRAITS).find(
        ([, traits]) => traits.refreshDemandHarness === harness_id,
      );
      const quota: QuotaSnapshot = {
        subject: {
          harness: harness_id,
          credential_route: "vendor_native",
          plan_label: null,
          subject_id: account.id,
        },
        source: (poll?.[0] ?? "codex_app_server") as QuotaSource,
        observed_at: new Date(now).toISOString(),
        freshness: "fresh",
        constraints: [
          {
            id: "week",
            label: "week",
            applies_to_request_kinds: ["text"],
            used_ratio: account.used_ratio,
            window_seconds: 604_800,
            resets_at: new Date(account.resetsAt).toISOString(),
            cooldown_until: null,
          },
        ],
      };
      return { profile, status, quota };
    }),
  );
}

it("reports the order next_up was picked by, also where a hand-written one has no effect", async () => {
  const harnesses = [...buildRegistry({ includeFakes: false }).keys()].sort();
  const rows = fixtures(harnesses);
  // Settings refuses the order where nothing dates a week; a hand can write it anywhere.
  const byHand = GlobalConfig.parse({
    harnesses: Object.fromEntries(
      harnesses.map((id) => [id, { profile_policy: { order: "weekly_reset_first" } }]),
    ),
    credential_profiles: rows.map(({ profile }) => profile),
  });
  updateGlobalConfig((cfg) => ({
    ...cfg,
    harnesses: byHand.harnesses,
    credential_profiles: byHand.credential_profiles,
  }));

  const pools = await accountPoolsProjection(
    noProjectRepoRoot(),
    createAccountEvidence(),
    rows.map(({ quota }) => quota),
    { statuses: [], profiles: rows },
  );
  expect(
    pools.filter(({ order }) => order !== "default").map((pool) => [pool.harness_id, pool.order]),
  ).toEqual(["agy", "claude", "codex"].map((id) => [id, "weekly_reset_first"]));
  // An OS-user login (Antigravity on macOS) cannot hold two accounts, so it picks none here.
  const picked = pools.flatMap(({ harness_id, next_up, order }) =>
    next_up.kind === "profile" ? [{ harness_id, order, account: next_up.profileId }] : [],
  );
  expect(picked.map(({ harness_id }) => harness_id)).toEqual(
    expect.arrayContaining(["claude", "codex", "cursor"]),
  );
  for (const { harness_id, order, account } of picked)
    expect(account, harness_id).toBe(PICKED_BY[order ?? "default"]);
});

async function project(rows: ReturnType<typeof fixtures>, harnesses: object) {
  const cfg = GlobalConfig.parse({
    credential_profiles: rows.map(({ profile }) => profile),
    harnesses,
  });
  updateGlobalConfig(() => cfg);
  const pools = await accountPoolsProjection(
    noProjectRepoRoot(),
    createAccountEvidence(),
    rows.map(({ quota }) => quota),
    { profiles: rows, statuses: [] },
  );
  return Object.fromEntries(pools.map((pool) => [pool.harness_id, pool]));
}

it("dates only a started week governing the configured model", async () => {
  const agy = fixtures(["agy"])[0];
  const codex = fixtures(["codex"])[0];
  const week = agy.quota.constraints[0];
  week.applies_to_models = ["gemini-fast"];
  agy.quota.constraints.push({
    ...week,
    id: "other",
    applies_to_models: ["gemini-slow"],
    resets_at: new Date(now + DAY).toISOString(),
  });
  codex.quota.constraints[0].used_ratio = 0;
  codex.quota.constraints[0].resets_at = new Date(now + 7 * DAY).toISOString();
  const pools = await project([agy, codex], {
    agy: { default_model: "gemini-fast" },
    codex: { profile_policy: { order: "weekly_reset_first" } },
  });
  expect(pools.agy.policy?.accounts[0].weekly_resets_at).toBe(week.resets_at);
  expect(pools.codex.policy?.accounts[0].weekly_resets_at).toBeNull();
});

it("names a live provider block before the weekly reserve", async () => {
  const claude = fixtures(["claude"])[0];
  const week = claude.quota.constraints[0];
  week.used_ratio = 0.8;
  const policy = {
    claude: { profile_policy: { accounts: { roomy: { weekly_keep_percent: 20 } } } },
  };
  const blockedUntil = new Date(now + 60000).toISOString();
  claude.quota.constraints.push({
    ...week,
    id: "short",
    window_seconds: 18000,
    used_ratio: null,
    resets_at: null,
    cooldown_until: blockedUntil,
  });
  const reason = async () => (await project([claude], policy)).claude.next_up;
  expect(await reason()).toMatchObject({
    kind: "none",
    reason: expect.stringContaining(blockedUntil),
  });
  claude.quota.constraints.pop();
  expect(await reason()).toMatchObject({ kind: "none", reason: expect.stringContaining("20%") });
});

function reserveRefusal(next: ControlPoolNextUp, account: string, percent: number) {
  expect(next.kind).toBe("none");
  const reason = next.kind === "none" ? next.reason : "";
  expect(reason).toContain(account);
  expect(reason).toContain(`${percent}%`);
  expect(reason).toMatch(/weekly reserve/i);
  expect(reason).not.toMatch(/\bpin\b|--profile/i);
  return reason;
}

it("names a 100% weekly reserve even when spent and dates only the other account", async () => {
  const [ordinary, held] = fixtures(["claude"]);
  const policy = {
    claude: { profile_policy: { accounts: { ending: { weekly_keep_percent: 100 } } } },
  };
  const reason = "100% weekly reserve prevents new work";
  const week = held.quota.constraints[0];
  week.used_ratio = 1;
  const alone = (await project([held], policy)).claude;
  expect(reserveRefusal(alone.next_up, "ending", 100)).not.toContain(week.resets_at);
  expect
    .soft(alone.policy?.accounts)
    .toMatchObject([{ profile_id: "ending", excluded_reason: reason, weekly_resets_at: null }]);

  const manual = (
    await project([held], {
      claude: {
        profile_policy: { accounts: { ending: { role: "manual", weekly_keep_percent: 100 } } },
      },
    })
  ).claude;
  expect(reserveRefusal(manual.next_up, "ending", 100)).not.toContain(week.resets_at);
  expect(manual.policy?.accounts[0]).toMatchObject({ role: "manual", excluded_reason: reason });

  const other = ordinary.quota.constraints[0];
  other.used_ratio = 1;
  const mixed = (await project([held, ordinary], policy)).claude;
  const mixedReason = reserveRefusal(mixed.next_up, "ending", 100);
  expect(mixedReason).toContain("roomy");
  expect(mixedReason).toContain(other.resets_at);
  expect(mixedReason).not.toContain(week.resets_at);
  expect.soft(mixed.policy?.accounts).toMatchObject([
    { profile_id: "ending", excluded_reason: reason },
    { profile_id: "roomy", excluded_reason: null },
  ]);

  // Even if the weekly reading shows quota left, a live cooldown cannot date this hold.
  week.used_ratio = 0.6;
  week.cooldown_until = new Date(now + 60_000).toISOString();
  const cooling = (await project([held], policy)).claude;
  const coolingReason = reserveRefusal(cooling.next_up, "ending", 100);
  expect(coolingReason).not.toContain(week.resets_at);
  expect(coolingReason).not.toContain(week.cooldown_until);
});

it("dates a partial weekly reserve and a spent window, but never a full reserve", async () => {
  const [row] = fixtures(["claude"]);
  const week = row.quota.constraints[0];
  const projectReserve = async (weekly_keep_percent: number) =>
    (
      await project([row], {
        claude: { profile_policy: { accounts: { roomy: { weekly_keep_percent } } } },
      })
    ).claude;

  week.used_ratio = 0.8;
  const full = await projectReserve(100);
  expect(reserveRefusal(full.next_up, "roomy", 100)).not.toContain(week.resets_at);
  expect(full.policy?.accounts[0].excluded_reason).toBe("100% weekly reserve prevents new work");

  const partial = await projectReserve(20);
  const reason = `weekly reserve of 20% reached; resets ${week.resets_at}`;
  expect(reserveRefusal(partial.next_up, "roomy", 20)).toContain(week.resets_at);
  expect(partial.policy?.accounts[0].excluded_reason).toBe(reason);

  week.used_ratio = 1;
  const spent = await projectReserve(20);
  expect(spent.next_up).toMatchObject({
    kind: "none",
    reason: expect.stringContaining(`over its quota window (earliest reset ${week.resets_at})`),
  });
  expect(spent.policy?.accounts[0].excluded_reason).toBeNull();
});
