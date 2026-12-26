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

it("reports the order next_up was picked by, also where a hand-written one has no effect", async () => {
  const harnesses = [...buildRegistry({ includeFakes: false }).keys()].sort();
  const rows = harnesses.flatMap((harness_id) =>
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
