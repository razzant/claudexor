/**
 * The owner's rules for single accounts (INV-135): `profile_policy.accounts` (role and
 * weekly reserve), `prioritize_expiring_bonus` and `skip_extra_usage`, and accounts the
 * provider proved to share one allowance. Each case goes through the paths that choose an
 * account: a pin, a thread's binding, the unpinned pool, rotation and native credits.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type {
  AccountPolicyFact,
  CredentialProfile,
  CredentialProfileStatus,
  HarnessRunSpec,
  PreProgressRefusalObservation,
  QuotaAdmissionSnapshot,
  QuotaConstraint,
} from "@claudexor/schema";
import { AccountRules, selectLogin, type LimitedAccount } from "./account-policy.js";
import { loginGeneration } from "./pre-progress-refusal.js";
import { assertPendingAssignment } from "./native-quota-assertion.js";
import { rankAccountPool, selectFromAccountPool } from "./account-pool.js";
import { resolveAccountForRun, type AccountResolutionContext } from "./account-resolution.js";
import { credentialPoolExhausted, poolRefusalRows } from "./credential-cooldown.js";
import { rotationExhaustionCandidates } from "./rotation-exhaustion.js";
import { catalogExhaustion } from "./reviewer-family-effort.js";
import { planReactiveRotation, type ProfilePolicy } from "./credential-profile-rotation.js";
import {
  admitFamilyMember,
  familyMemberBlock,
  prepareFamilyAccount,
  withReviewerFamilyGate,
} from "./family-account-admission.js";
import { admitPreparedProcessing, runCliHarness } from "@claudexor/core";
import { BudgetLedger } from "@claudexor/budget";
import { GlobalConfig, POLL_REPEATED_AT, USAGE_CONFIRMED_AT } from "@claudexor/schema";
import { creditPolicyCheck } from "./lane-admission.js";
import { OrchestratorCredentials } from "./orchestrator-credentials.js";
import type { RoutedAdapter, RunInput } from "./orchestrator.js";
import { nextEligibleProfile } from "./next-eligible-profile.js";

const NOW = Date.parse("2026-08-18T00:01:00Z");
const HOUR = 3_600_000;
const WEEK = 604_800;
/** An instant `hours` after the decision, and one `minutes` before it. */
const at = (hours: number) => new Date(NOW + hours * HOUR).toISOString();
const ago = (minutes: number) => new Date(NOW - minutes * 60_000).toISOString();

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(NOW);
});
afterEach(() => vi.useRealTimers());

const row = (id: string, over: Partial<CredentialProfile> = {}): CredentialProfile => ({
  profile_id: id,
  harness_id: "claude",
  display_name: id,
  credential_kind: "config_dir_login",
  isolation_locator: `/tmp/claudexor-test/profiles/claude-${id}`,
  secret_ref: null,
  enabled: true,
  created_at: null,
  ...over,
});
const week = (used_ratio: number | null, resets = 48, over: Partial<QuotaConstraint> = {}) =>
  ({
    id: "seven_day",
    label: "Weekly",
    used_ratio,
    window_seconds: WEEK,
    resets_at: at(resets),
    cooldown_until: null,
    ...over,
  }) as QuotaConstraint;
const fiveHours = (used_ratio: number) =>
  week(used_ratio, 3, { id: "five_hour", label: "5 hour", window_seconds: 18_000 });
/** The provider's refusal of an account, open again in an hour. */
const cooling = week(null, 0, {
  id: "cooldown",
  window_seconds: null,
  resets_at: null,
  cooldown_until: at(1),
});
function usage(
  id: string,
  constraints: QuotaConstraint[],
  over: Partial<QuotaAdmissionSnapshot> = {},
): QuotaAdmissionSnapshot {
  return {
    subject: {
      harness: "claude",
      credential_route: "vendor_native",
      plan_label: null,
      subject_id: id,
    },
    constraints,
    source: "claude_oauth_usage",
    observed_at: ago(1),
    freshness: "fresh",
    ...over,
  };
}
const fact = (profile_id: string, over: Partial<AccountPolicyFact>): AccountPolicyFact => ({
  harness_id: "claude",
  profile_id,
  ...over,
});
const bonus = (id: string, hours: number) => fact(id, { bonus_expires_at: at(hours) });
const paid = (id: string, extra_usage_enabled = true) => fact(id, { extra_usage_enabled });
/** Accounts the provider proved to spend one allowance. */
const shared = (...ids: string[]) => ids.map((id) => fact(id, { shared_key: "one-workspace" }));
const refused = (profile_id: string): PreProgressRefusalObservation => ({
  harness_id: "claude",
  profile_id,
  requested_model: "sonnet",
  observed_at: ago(1),
  expires_at: "2099-01-01T00:00:00.000Z",
});

type Saved = Partial<ProfilePolicy>;
const policyOf = (saved: Saved): ProfilePolicy => ({
  limit_action: "rotate",
  rotation_eligible: [],
  headroom_threshold: 1,
  ...saved,
});
interface World {
  ids?: string[];
  saved?: Saved;
  facts?: AccountPolicyFact[];
  snapshots?: QuotaAdmissionSnapshot[];
  registry?: CredentialProfile[];
}
const manual = (id: string): Saved => ({ accounts: { [id]: { role: "manual" } } });
const keep = (id: string, weekly_keep_percent = 20): Saved => ({
  accounts: { [id]: { weekly_keep_percent } },
});

/** The unpinned pool in its order, spent accounts last. */
function pool({ ids = ["a", "b", "c"], saved = {}, facts, snapshots = [], registry }: World) {
  const rows = registry ?? ids.map((id) => row(id));
  const policy = policyOf(saved);
  return (over: Partial<Parameters<typeof rankAccountPool>[0]> = {}) =>
    rankAccountPool({
      registry: rows,
      harnessId: "claude",
      snapshots,
      readyProfileIds: new Set(rows.map((r) => r.profile_id)),
      headroomThreshold: policy.headroom_threshold,
      model: "sonnet",
      order: policy.order,
      rules: new AccountRules({ registry: rows, harnessId: "claude", policy, facts }),
      ...over,
    }).map(({ profile, verdict }) =>
      verdict.kind === "exhausted" ? `(${profile.profile_id})` : profile.profile_id,
    );
}

/** The account a run leaving `limited` goes to, or null. */
function rotation({ ids = ["a", "b", "c"], saved = {}, facts, snapshots = [], registry }: World) {
  const limited = row("limited");
  const rows = [limited, ...(registry ?? ids.map((id) => row(id)))];
  const policy = policyOf(saved);
  return (current = limited, refusals: PreProgressRefusalObservation[] = []) =>
    nextEligibleProfile(
      rows,
      "claude",
      policy,
      current,
      snapshots,
      new Set(rows.map((r) => r.profile_id)),
      new Set(),
      "sonnet",
      () => ({ refusals }),
      new AccountRules({ registry: rows, harnessId: "claude", policy, facts }),
    )?.profile_id ?? null;
}

const loginStatus = (
  { profile_id, harness_id }: CredentialProfile,
  over: Partial<CredentialProfileStatus> = {},
): CredentialProfileStatus => ({
  profile_id,
  harness_id,
  availability: "available",
  verification: "passed",
  verification_source: "local_store",
  detail: "test probe",
  last_verified_at: null,
  ...over,
});

/** One run's account through the resolver, with what it reported. */
function resolve(world: World, over: Partial<AccountResolutionContext> = {}) {
  const { ids = ["a", "b", "c"], saved = {}, facts, snapshots = [] } = world;
  const registry = world.registry ?? ids.map((id) => row(id));
  const events: Array<{ type: string; payload: Record<string, unknown> }> = [];
  const pin = (id: string) => registry.find((r) => r.profile_id === id)!;
  const run = (choice: { pinned?: string; bound?: string } = {}) =>
    resolveAccountForRun({
      harnessId: "claude",
      registry,
      policy: policyOf(saved),
      snapshots,
      quota: { snapshots, absences: [], ...(facts ? { accountFacts: facts } : {}) },
      unusable: [],
      probe: async (profile) => loginStatus(profile),
      pinnedProfile: choice.pinned ? pin(choice.pinned) : null,
      boundProfileId: choice.bound ?? null,
      threadId: choice.bound ? "thread" : null,
      model: "sonnet",
      defaultRoute: "local_session",
      nativeCredentialsDisabled: false,
      authPreference: "subscription",
      notePoolApiKeyRoute: () => {},
      emit: (type, payload) => events.push({ type, payload }),
      ...over,
    }).then((profile) => profile?.profile_id ?? null);
  return { run, events };
}

/** What a choice was refused with. */
const refusal = (choice: Promise<unknown>) =>
  choice.then(
    (account) => {
      throw new Error(`expected a refusal, got ${String(account)}`);
    },
    (error: unknown) => error,
  );
/** Why a refused pool passed over each account. */
const passedOver = (error: unknown) =>
  poolRefusalRows(error)?.map((row) => `${row.profile_id}: ${row.rejected}`);

describe("the order of automatic choices", () => {
  const both: Saved = { order: "weekly_reset_first", prioritize_expiring_bonus: true };
  /** A's week ends in two hours; B has a bonus reset; C is a reserve with an earlier bonus. */
  const world = (bonusOfB: number): World => ({
    saved: { ...both, accounts: { c: { role: "reserve" } } },
    snapshots: [
      usage("a", [week(0.9, 2)]),
      usage("b", [week(0.1, 96)]),
      usage("c", [week(0.1, 96)]),
    ],
    facts: [bonus("b", bonusOfB), bonus("c", 1)],
  });

  it("compares the week's end with the bonus expiry, and keeps reserves behind", () => {
    expect(pool(world(4))()).toEqual(["a", "b", "c"]);
    expect(rotation(world(4))()).toBe("a");
    // B's bonus now expires before A's week ends.
    expect(pool(world(1))()).toEqual(["b", "a", "c"]);
    expect(rotation(world(1))()).toBe("b");
  });

  it("orders by the bonus alone when only that switch is on, and otherwise ignores it", () => {
    const facts = [bonus("b", 30), bonus("c", 4)];
    // a has the most room left and leads the default order.
    const snapshots = [
      usage("a", [week(0.1, 1)]),
      usage("b", [week(0.5)]),
      usage("c", [week(0.7)]),
    ];
    expect(pool({ facts, snapshots })()).toEqual(["a", "b", "c"]);
    expect(rotation({ facts, snapshots })()).toBe("a");
    const saved: Saved = { prioritize_expiring_bonus: true };
    // The week's end is no date of this switch: a follows the two dated accounts.
    expect(pool({ saved, facts, snapshots })()).toEqual(["c", "b", "a"]);
    expect(rotation({ saved, facts, snapshots })()).toBe("c");
    // A bonus that has expired since the poll gives no priority.
    expect(pool({ saved, facts: [bonus("b", -1)], snapshots })()).toEqual(["a", "b", "c"]);
  });

  it("puts a recent refusal of this model last among equals, and a reserve behind even that", () => {
    const saved: Saved = {
      prioritize_expiring_bonus: true,
      accounts: { c: { role: "reserve" } },
    };
    const facts = [bonus("a", 1), bonus("b", 2), bonus("c", 1)];
    const refusals = [refused("a")];
    expect(pool({ saved, facts })({ refusals })).toEqual(["b", "a", "c"]);
    expect(rotation({ saved, facts })(undefined, refusals)).toBe("b");
    // A reserve is used only when no ordinary account can be.
    expect(rotation({ ids: ["a", "c"], saved, facts })(undefined, refusals)).toBe("a");
    expect(rotation({ ids: ["c"], saved, facts })()).toBe("c");
  });

  it("changes nothing while no rule is saved, whatever the provider reports", () => {
    const facts = [bonus("c", 1), paid("a"), paid("b", false)];
    const snapshots = [usage("a", [week(0.6)]), usage("b", [week(0.2)]), usage("c", [week(0.4)])];
    expect(pool({ facts, snapshots })()).toEqual(["b", "c", "a"]);
    expect(rotation({ facts, snapshots })()).toBe("a");
    // An older quota source states no facts at all: the saved rules still hold.
    const saved: Saved = { ...both, skip_extra_usage: true, ...manual("a") };
    expect(pool({ saved, snapshots })()).toEqual(["b", "c"]);
    expect(rotation({ saved })()).toBe("b");
  });
});

describe("accounts taken out of automatic choices", () => {
  it.each<[string, World]>([
    ["manual", { saved: manual("a") }],
    ["known paid extra usage", { saved: { skip_extra_usage: true }, facts: [paid("a")] }],
  ])("%s: no automatic path takes it, a strict pin does", async (_name, world) => {
    expect(pool(world)()).toEqual(["b", "c"]);
    expect(rotation(world)()).toBe("b");
    expect(await resolve(world).run()).toBe("b");
    expect(await resolve(world).run({ bound: "a" })).toBe("b");
    expect(await resolve(world).run({ pinned: "a" })).toBe("a");
  });

  it("skips paid extra usage only where it is known and the switch is on", () => {
    const facts = [paid("a"), paid("b", false)];
    expect(pool({ facts })()).toEqual(["a", "b", "c"]);
    // c reports nothing: unknown is not a reason to lose an account.
    expect(pool({ facts, saved: { skip_extra_usage: true } })()).toEqual(["b", "c"]);
  });

  it("names the rule, not a quota or a sign-in, when nothing else can serve", async () => {
    const saved: Saved = { skip_extra_usage: true, ...manual("a") };
    const { run, events } = resolve({ ids: ["a", "b"], saved, facts: [paid("b")] });
    const error = await refusal(run());
    expect(error).toMatchObject({
      code: "credential_pool_exhausted",
      message: expect.stringContaining(
        'held back by account settings: "a" (manual only; pin it to use it), "b" (paid extra usage is on; pin it to use it)',
      ),
      problem: {
        context: {
          poolCauses: [],
          resetsAt: null,
          heldAccounts: [{ credentialProfileId: "a" }, { credentialProfileId: "b" }],
        },
      },
    });
    expect(passedOver(error)).toEqual(["a: manual_only", "b: extra_usage_enabled"]);
    expect(events).toMatchObject([
      { type: "route.account.pool_exhausted", payload: { reason: "empty", resets_at: null } },
    ]);
  });
});

describe("a 100% weekly reserve", () => {
  const saved = keep("a", 100);
  const heldAccounts = [{ credentialProfileId: "a", reason: expect.stringContaining("100%") }];

  it.each([
    ["owner_reserve", [fiveHours(0.9)]],
    ["provider_cooldown", [fiveHours(0.9), cooling]],
  ] as const)("keeps the controlling %s evidence on a held pin", async (basis, windows) => {
    const { run, events } = resolve({
      saved: { ...saved, headroom_threshold: 0.8 },
      snapshots: [usage("a", [...windows])],
    });
    await expect(run({ pinned: "a" })).rejects.toMatchObject({
      resetsAt: null,
      quotaRefusal: { basis, threshold: 0.8 },
      problem: { context: { heldAccounts } },
    });
    expect(events[0]?.payload).toMatchObject({ basis, threshold: 0.8 });
    expect(events[0]?.payload).not.toHaveProperty("weekly_keep_percent");
  });

  it("keeps the reviewer pool refusal when the only unread account has a full reserve", async () => {
    const excluded = new Map([["b", "family absent"]]);
    const { run } = resolve(
      { ids: ["a", "b"], saved },
      { excludedProfileIds: new Set(excluded.keys()) },
    );
    const error = await refusal(run());
    expect(catalogExhaustion(error, "claude", "family/sonnet", excluded)).toMatchObject({
      code: "credential_pool_exhausted",
      resetsAt: null,
      problem: { context: { poolCauses: [], heldAccounts } },
    });
  });

  it.each([{ rotation_eligible: [] }, { rotation_eligible: ["a"] }])(
    "keeps a disabled login out of heldAccounts (rotation $rotation_eligible)",
    async ({ rotation_eligible }) => {
      const registry = [row("a", { enabled: false })];
      const error = await refusal(
        resolve({ registry, saved: { ...saved, rotation_eligible } }).run(),
      );
      expect(passedOver(error)).toEqual(["a: disabled"]);
      expect(error).not.toHaveProperty("problem.context.heldAccounts");
    },
  );

  it("keeps a late 100% weekly reserve out of a family member's quota fold", async () => {
    const registry = [row("a"), row("b")];
    const snapshots = [usage("a", [fiveHours(1)]), usage("b", [week(1, 12)])];
    let policy = policyOf({});
    const block = familyMemberBlock(
      () => snapshots,
      "claude",
      "local_session",
      undefined,
      undefined,
      {
        pinned: false,
        rules: () => new AccountRules({ registry, harnessId: "claude", policy }),
      },
    );
    const first = { profile: registry[0]! };
    await expect(
      prepareFamilyAccount({
        harnessId: "claude",
        model: "family/sonnet",
        defaultRoute: "local_session",
        admission: () => first,
        admit: async () => {
          throw new Error("unexpected assignment");
        },
        restore: () => {},
        prepare: async () => {
          policy = policyOf(saved);
          return {
            model: "sonnet",
            costBasis: { nativeMode: null, kind: "unknown", source: "fixture" },
            receipt: {
              requested: null,
              submitted: null,
              submittedNative: "sonnet",
              observed: "unknown",
              observedNative: [],
              reason: null,
              source: "fixture",
            },
          };
        },
        seam: {
          memberBlock: () => block,
          reselect: async (_h, _m, _route, excludedProfileIds) => {
            await resolve({ registry, saved, snapshots }, { excludedProfileIds }).run();
            throw new Error("expected an exhausted sibling");
          },
        },
      }),
    ).rejects.toMatchObject({
      code: "credential_pool_exhausted",
      resetsAt: at(12),
      problem: { context: { poolCauses: ["quota"], heldAccounts } },
    });
  });

  it.each([false, true])(
    "preserves a rotation's stream-only reset without inferring a quota cause (full reserve sibling %s)",
    (sibling) => {
      const candidates = rotationExhaustionCandidates({
        harnessId: "claude",
        current: row("b"),
        registry: sibling ? [row("a"), row("b")] : [row("b")],
        policy: policyOf(saved),
        readyProfileIds: new Set(["a"]),
        snapshots: [usage("a", [week(0, 1)])],
        reason: "vendor_limit_rejected",
      });
      expect(
        credentialPoolExhausted({
          harnessId: "claude",
          profileId: "b",
          reason: "vendor_limit_rejected",
          candidates,
          subjectLimit: { resets_at: at(12) },
        }),
      ).toMatchObject({
        resetsAt: at(12),
        problem: { context: { poolCauses: ["unavailable"], ...(sibling ? { heldAccounts } : {}) } },
      });
    },
  );

  it("reports a spent window under a full reserve without dating the pool", () => {
    const registry = [row("a")];
    expect(
      selectFromAccountPool({
        registry,
        rules: new AccountRules({ registry, harnessId: "claude", policy: policyOf(saved) }),
        harnessId: "claude",
        headroomThreshold: 1,
        snapshots: [usage("a", [fiveHours(1)])],
        readyProfileIds: new Set(["a"]),
      }),
    ).toMatchObject({ outcome: "exhausted", reserveOnly: false, resets_at: null });
  });

  it("keeps the other account's date in the selection when the protected week is unknown or spent", () => {
    const registry = [row("a"), row("b")];
    const rules = new AccountRules({ registry, harnessId: "claude", policy: policyOf(saved) });
    for (const windows of [[], [fiveHours(1)]]) {
      expect(
        selectFromAccountPool({
          registry,
          rules,
          harnessId: "claude",
          headroomThreshold: 1,
          snapshots: [usage("a", windows), usage("b", [week(1, 12)])],
          readyProfileIds: new Set(["a", "b"]),
        }),
      ).toMatchObject({ outcome: "exhausted", resets_at: at(12) });
    }
  });

  it.each([
    ["fresh week", [week(0)]],
    ["missing week", []],
    ["provider block", [week(0), cooling]],
    ["spent five-hour window", [week(0), fiveHours(1)]],
  ] as const)("promises no automatic reset for a pool or pin with %s", async (_, windows) => {
    const { run, events } = resolve({ ids: ["a"], saved, snapshots: [usage("a", [...windows])] });
    const error = await refusal(run());
    expect(error).toMatchObject({
      resetsAt: null,
      problem: { context: { poolCauses: [], heldAccounts } },
      message: expect.not.stringMatching(/resets|2026-/),
    });
    expect(passedOver(error)).toEqual(["a: weekly_reserve_full"]);
    await expect(run({ pinned: "a" })).rejects.toMatchObject({
      code: "subscription_window_exhausted",
      resetsAt: null,
      message: expect.stringContaining("100%"),
      problem: { context: { resetsAt: null } },
    });
    expect(events.map(({ payload }) => payload.resets_at)).toEqual([null, null]);
  });

  it("leaves the cause and reset to the other account, even on rotation", async () => {
    const snapshots = [usage("a", [week(0, 1)]), usage("b", [week(1, 12)])];
    const expected = {
      resetsAt: at(12),
      problem: { context: { poolCauses: ["quota"], heldAccounts } },
    };
    const { run } = resolve({ ids: ["a", "b"], saved, snapshots });
    await expect(run()).rejects.toMatchObject(expected);
    const reason = "vendor_limit_rejected";
    const rotate = (id: string) => {
      const candidates = rotationExhaustionCandidates({
        harnessId: "claude",
        current: row(id),
        registry: [row("a"), row("b")],
        policy: policyOf(saved),
        readyProfileIds: new Set(["a", "b"]),
        snapshots,
        reason,
      });
      expect(candidates[0]).toMatchObject({ rejected: "weekly_reserve_full", resets_at: null });
      return credentialPoolExhausted({
        harnessId: "claude",
        profileId: id,
        reason,
        candidates,
        subjectLimit: { resets_at: at(1) },
      });
    };
    expect(rotate("b")).toMatchObject(expected);
    expect(rotate("a")).toMatchObject(expected);
  });

  it("leaves sign-in as the only remedy even if the held login cannot be checked", async () => {
    const { run } = resolve(
      { ids: ["a", "b"], saved },
      {
        probe: async (p) =>
          loginStatus(p, {
            availability: p.profile_id === "a" ? "unknown" : "unavailable",
            verification: "not_run",
          }),
      },
    );
    await expect(run()).rejects.toMatchObject({
      problem: {
        context: {
          poolCauses: ["auth"],
          resetsAt: null,
          heldAccounts,
          signInAccounts: [{ credentialProfileId: "b", state: "required" }],
        },
      },
    });
  });
});

describe("the weekly reserve", () => {
  const { limits } = {
    limits: (snapshots: QuotaAdmissionSnapshot[], saved: Saved = keep("a"), model = "sonnet") => {
      const registry = [row("a")];
      return new AccountRules({ registry, harnessId: "claude", policy: policyOf(saved) }).limits({
        snapshots,
        profile: registry[0]!,
        headroomThreshold: saved.headroom_threshold ?? 1,
        model,
        now: NOW,
      });
    },
  };

  it("stops new work at exactly the saved share of the week, the owner's own margin included", () => {
    expect(limits([usage("a", [week(0.79)])]).breach).toBeNull();
    for (const used of [0.8, 1 - 0.2, 0.81])
      expect(limits([usage("a", [week(used)])]).breach).toEqual({
        constraint_id: "seven_day",
        used_ratio: used,
        threshold: 0.8,
        resets_at: at(48),
        weekly_keep_percent: 20,
      });
    // 100% of the week kept: the account takes no new work at all.
    expect(limits([usage("a", [week(0)])], keep("a", 100)).breach).toMatchObject({
      used_ratio: 0,
      resets_at: null,
    });
    // It is the week that is kept: a nearly spent five-hour window is not its business.
    expect(limits([usage("a", [week(0.1), fiveHours(0.95)])]).breach).toBeNull();
  });

  it.each<[string, QuotaAdmissionSnapshot[]]>([
    ["no reading at all", []],
    ["a poll without a weekly window", [usage("a", [fiveHours(0.1)])]],
    ["an unmeasured week", [usage("a", [week(null)])]],
    ["a poll older than five minutes", [usage("a", [week(0.1)], { observed_at: ago(6) })]],
    ["a stale poll", [usage("a", [week(0.1)], { freshness: "stale" })]],
    ["a previous login", [usage("a", [week(0.1)], { datesNoWeek: "any_request" })]],
    ["denied ordinary usage", [usage("a", [week(0.1)], { datesNoWeek: "ordinary_usage" })]],
    ["a future poll", [usage("a", [week(0.1)], { observed_at: at(1) })]],
    ["an image-only week", [usage("a", [week(0.1, 1, { applies_to_request_kinds: ["image"] })])]],
    ["a week that has reset since the poll", [usage("a", [week(0.1, -0.01)])]],
    ["a reading from before a bonus reset", [usage("a", [week(0.95)], { freshness: "unknown" })]],
    [
      "only a reading a run brought along",
      [usage("a", [week(0.1)], { source: "claude_rate_limit_event" })],
    ],
    ["only another model's week", [usage("a", [week(0.1, 48, { applies_to_models: ["opus"] })])]],
    ["another account's week", [usage("b", [week(0.1)])]],
  ])("takes no new work on %s, a pin included", async (_name, snapshots) => {
    expect(limits(snapshots).breach).toMatchObject({ used_ratio: null, resets_at: null });
    const world: World = { saved: keep("a"), snapshots };
    expect(pool(world)()).toEqual(["b", "c", "(a)"]);
    expect(rotation(world)()).toBe("b");
    await expect(resolve(world).run({ pinned: "a" })).rejects.toMatchObject({
      code: "subscription_window_exhausted",
      message: expect.stringContaining("no current reading shows how much is left"),
      quotaRefusal: { basis: "owner_reserve", usedRatio: null, constraintId: null },
    });
  });

  it("still knows the reserve is reached from an aged reading or a run's later one", () => {
    const reached = { used_ratio: 0.9, weekly_keep_percent: 20 };
    // Usage only grows inside a week that has not reset.
    const aged = usage("a", [week(0.9)], { observed_at: ago(20), freshness: "stale" });
    expect(limits([aged]).breach).toMatchObject(reached);
    const later = usage("a", [week(0.9)], {
      source: "claude_rate_limit_event",
      observed_at: ago(0.5),
    });
    expect(limits([usage("a", [week(0.5)]), later]).breach).toMatchObject(reached);
  });

  it("alone counts a reading from the poll that last confirmed it", () => {
    const [threshold, unknown] = [{ headroom_threshold: 0.8 }, { used_ratio: null }];
    const kept = (used: number, over: Partial<QuotaAdmissionSnapshot> = {}) => [
      usage("a", [week(used)], {
        observed_at: ago(40),
        freshness: "stale",
        [USAGE_CONFIRMED_AT]: ago(1),
        ...over,
      }),
    ];
    expect(limits(kept(0.79)).breach).toBeNull();
    expect(limits(kept(0.8)).breach).toMatchObject({ used_ratio: 0.8, weekly_keep_percent: 20 });
    // The collective threshold still finds no current usage in it.
    expect(limits(kept(0.8), threshold).breach).toBeNull();
    // Beside the reserve it refuses what the same poll shows over it. A window that poll shows
    // spent, with no reset named, stays the owner's refusal, which no credit gets past.
    const beside = (window: QuotaConstraint) => kept(0.1, { constraints: [week(0.1), window] });
    expect(limits(beside(fiveHours(0.89))).breach).toBeNull();
    expect(limits(beside(fiveHours(0.89)), { ...keep("a"), ...threshold }).breach).toEqual({
      constraint_id: "five_hour",
      used_ratio: 0.89,
      threshold: 0.8,
      resets_at: at(3),
    });
    for (const spent of [fiveHours(1), week(1)])
      expect(limits(beside({ ...spent, resets_at: null })).breach).toMatchObject(unknown);
    // A run's reading from before that poll is not the latest, whichever poll dates the week.
    const run = usage("a", [week(0.85)], {
      source: "claude_statusline",
      observed_at: ago(16),
      freshness: "stale",
    });
    expect(limits([...kept(0.1, { [POLL_REPEATED_AT]: ago(17) }), run]).breach).toBeNull();
    // A reset or a login since that poll leaves the week unknown.
    expect(limits(kept(0.1, { freshness: "unknown" })).breach).toMatchObject(unknown);
    expect(limits(kept(0.1, { datesNoWeek: "any_request" })).breach).toMatchObject(unknown);
  });

  it("keeps an independent image allowance usable after a text-only denial", async () => {
    const snapshots = [usage("a", [week(0.1)], { datesNoWeek: "ordinary_usage" })];
    expect(
      await resolve({ saved: keep("a"), snapshots }, { requestKind: "image" }).run({ pinned: "a" }),
    ).toBe("a");
  });

  it("is refused for a pin with its own words, apart from the collective threshold", async () => {
    const snapshots = [usage("a", [week(0.85), fiveHours(0.2)])];
    const own = resolve({ saved: keep("a"), snapshots });
    const error = await refusal(own.run({ pinned: "a" }));
    expect(error).not.toHaveProperty("problem.context.heldAccounts");
    expect(error).toMatchObject({
      code: "subscription_window_exhausted",
      message: expect.stringContaining("has reached its saved weekly reserve of 20%"),
      resetsAt: at(48),
      quotaRefusal: { basis: "owner_reserve", threshold: 0.8 },
    });
    expect(own.events).toEqual([
      {
        type: "route.profile.headroom_exceeded",
        payload: expect.objectContaining({ weekly_keep_percent: 20, threshold: 0.8 }),
      },
    ]);
    // The same usage under a collective threshold keeps the collective wording.
    const collective = resolve({ saved: { headroom_threshold: 0.8 }, snapshots });
    await expect(collective.run({ pinned: "a" })).rejects.toThrow("headroom_threshold 80%");
    // An account without a reserve of its own is not touched by a's.
    expect(await resolve({ saved: keep("a"), snapshots }).run({ pinned: "b" })).toBe("b");
  });

  it("lets a spent window and a provider's refusal speak before the owner's reserve", () => {
    expect(limits([usage("a", [week(0.85), fiveHours(1)])]).breach).toMatchObject({
      constraint_id: "five_hour",
      used_ratio: 1,
    });
    const known = limits([usage("a", [cooling])]);
    // The week is unknown too, which adds nothing to a refusal that is known.
    expect(known).toMatchObject({ breach: null, block: { kind: "cooldown" } });
  });

  it("dates a pool by the reserve that ends first, and by nothing when a week is unknown", async () => {
    const saved: Saved = {
      accounts: { a: { weekly_keep_percent: 20 }, b: { weekly_keep_percent: 50 } },
    };
    const reached = [usage("a", [week(0.9, 60)]), usage("b", [week(0.6, 30)])];
    await expect(
      resolve({ ids: ["a", "b"], saved, snapshots: reached }).run(),
    ).rejects.toMatchObject({
      code: "credential_pool_exhausted",
      resetsAt: at(30),
      message: expect.stringContaining(`"a" (weekly reserve of 20% reached; resets ${at(60)})`),
      problem: { context: { poolCauses: ["quota"] } },
    });
    const { run, events } = resolve({ ids: ["a", "b"], saved, snapshots: reached.slice(1) });
    const error = await refusal(run());
    expect(error).toMatchObject({
      code: "credential_pool_exhausted",
      resetsAt: null,
      message: expect.stringContaining(
        '"a" (current weekly usage is unknown, so its 20% weekly reserve cannot be checked)',
      ),
      problem: { context: { poolCauses: ["unavailable", "quota"] } },
    });
    expect(passedOver(error)).toEqual(["a: weekly_usage_unknown", "b: headroom_exceeded"]);
    expect(events).toMatchObject([{ payload: { reason: "exhausted", resets_at: null } }]);
  });
});

describe("first CLI send after preparation", () => {
  it.each(["removed", "new login", "recreated", "manual", "over threshold", "unchanged"])(
    "checks only the receiving subscription before custody: %s",
    async (change) => {
      const a = row("a");
      let registry = [a, row("b")];
      let saved: Saved = {};
      let generation = 0;
      const window = fiveHours(0.5);
      const check = familyMemberBlock(
        () => [usage("a", [window])],
        "claude",
        null,
        undefined,
        () => 0.9,
        {
          pinned: false,
          rules: () =>
            new AccountRules({
              registry,
              harnessId: "claude",
              policy: saved,
              bindingGeneration: () => generation,
            }),
        },
      );
      const spec = admitFamilyMember(
        { credential_profile: a, extra: {} } as HarnessRunSpec,
        "sonnet",
        check,
      );
      await admitPreparedProcessing(spec);
      const steps: string[] = [];
      const launch = () =>
        runCliHarness({
          spec,
          bin: "synthetic",
          args: [],
          parseEvent: () => null,
          persistBeforeSpawn: async () => {
            steps.push("opened");
            registry = [a]; // A different login leaving is harmless.
            if (change === "removed") registry = [];
            if (change === "new login") generation++;
            if (change === "recreated") registry = [row("a", { created_at: at(0) })];
            if (change === "manual") saved = manual("a");
            if (change === "over threshold") window.used_ratio = 0.9;
          },
          beforeSpawn: () => {
            steps.push("custody");
          },
          onTerminationConfirmed: () => {
            steps.push("closed");
          },
          spawn: async function* () {
            steps.push("sent");
            yield { type: "exit", code: 0, signal: null };
          },
        });
      if (change === "unchanged") {
        for await (const event of launch()) expect(event.type).toBe("completed");
        saved = manual("a");
        await admitPreparedProcessing(spec);
        for await (const event of launch()) expect(event.type).toBe("completed");
        expect(steps.filter((s) => s === "sent")).toHaveLength(2);
      } else {
        await expect(launch().next()).rejects.toMatchObject({ accountScoped: true });
        expect(steps).toEqual(["opened", "closed"]);
      }
    },
  );

  it("allows sibling subscriptions while a login window leaves bindingGeneration NaN, and still blocks known login changes or rule holds", () => {
    const a = row("a");
    let epoch = Number.NaN;
    let registry = [a];
    let saved: Saved = {};
    const check = (profile: CredentialProfile) =>
      new AccountRules({
        registry,
        harnessId: "claude",
        policy: saved,
        bindingGeneration: () => epoch,
      }).assignmentHold(profile, { pinned: false });

    // Selected during an open login window (NaN -> NaN -> finite 1) stays allowed.
    const duringWindow = selectLogin(a, () => epoch);
    expect(check(duringWindow)).toBeNull();
    epoch = 1;
    expect(check(duringWindow)).toBeNull();
    // Once the window closed and a finite generation latched, a subsequent login change still refuses.
    epoch = 2;
    expect(check(duringWindow)).toBe("subscription login changed");

    // Selected at finite 1, then a sibling login window opens (1 -> NaN) stays allowed;
    // when that window closes at 2 (known change), it refuses.
    epoch = 1;
    const beforeWindow = selectLogin(a, () => epoch);
    epoch = Number.NaN;
    expect(check(beforeWindow)).toBeNull();
    // Removal and rule holds still enforce while a login window is open.
    saved = manual("a");
    expect(check(beforeWindow)).toBe("manual only; pin it to use it");
    saved = {};
    registry = [];
    expect(check(beforeWindow)).toBe("subscription disabled, removed or replaced");
    registry = [a];
    epoch = 2;
    expect(check(beforeWindow)).toBe("subscription login changed");
  });

  it("never treats observation generation as bindingGeneration", () => {
    const legacy = { live: () => [], generation: () => 1, record() {}, clear() {} };
    expect(loginGeneration(legacy)).toBeUndefined();
    const withBinding = { ...legacy, bindingGeneration: () => 7 };
    expect(loginGeneration(withBinding)?.("claude", "a")).toBe(7);
  });
});

describe("accounts proven to spend one allowance", () => {
  const facts = shared("a", "b");

  it.each(["run", "review"])(
    "checks a %s's exact member through its first native write only",
    async (kind) => {
      const profile = row("a");
      const rules = () =>
        new AccountRules({
          registry: [profile, row("b")],
          harnessId: "claude",
          policy: keep("b"),
          facts,
        });
      const scoped = week(0.7, 36, { id: "specific", applies_to_models: ["sonnet-high"] });
      const snapshots = () => [usage("b", [week(0.2), scoped])];
      const assign = async (member: string) => {
        const spec = {
          session_id: member,
          credential_profile: profile,
          model_hint: "family/sonnet",
          processing: { submittedNative: member },
          extra: {},
        } as unknown as HarnessRunSpec;
        if (kind === "review") {
          const panel = {
            reviewers: [{ adapter: { id: "claude" }, profilePinned: true }],
          } as unknown as Parameters<typeof withReviewerFamilyGate>[0];
          await withReviewerFamilyGate(panel, snapshots, undefined, rules).onBeforeDispatch!(
            0,
            spec,
          );
          return spec;
        }
        const check = familyMemberBlock(snapshots, "claude", null, undefined, undefined, {
          rules,
          pinned: true,
        });
        const ready = admitFamilyMember(spec, member, check);
        await admitPreparedProcessing(ready);
        return ready;
      };
      const member = "sonnet-high";
      const ready = await assign(member);
      const write = () =>
        (ready.extra.assertNativeSendQuota as (spec: HarnessRunSpec, id: string) => void)(
          ready,
          member,
        );
      scoped.used_ratio = 0.85;
      expect(write).toThrow("weekly reserve of 20%");
      scoped.used_ratio = 0.7;
      expect(write).not.toThrow();
      scoped.used_ratio = 0.85;
      expect(write).not.toThrow(); // handback in an already started call
      await expect(assign(member)).rejects.toMatchObject({
        quotaRefusal: { basis: "owner_reserve", usedRatio: 0.85 },
      });
      await expect(assign("sonnet-low")).resolves.toBeDefined();
      scoped.used_ratio = 1;
      expect(write).toThrow("vendor window");
    },
  );

  it("take the strictest rule either was given, each under its own name", () => {
    const rulesFor = (saved: Saved, registry = ["a", "b", "c"].map((id) => row(id))) =>
      new AccountRules({ registry, harnessId: "claude", policy: policyOf(saved), facts });
    const saved: Saved = {
      accounts: {
        a: { weekly_keep_percent: 10 },
        b: { role: "reserve", weekly_keep_percent: 30 },
        c: { weekly_keep_percent: 90 },
      },
    };
    expect(["a", "b", "c"].map((id) => rulesFor(saved).of(id))).toMatchObject([
      { role: "reserve", weeklyKeepPercent: 30, sharedWith: ["b"], excluded: null },
      { role: "reserve", weeklyKeepPercent: 30, sharedWith: ["a"], excluded: null },
      { role: "auto", weeklyKeepPercent: 90, sharedWith: [] },
    ]);
    // Manual on one alias is manual on the allowance.
    expect(rulesFor(manual("b")).of("a")).toMatchObject({
      role: "manual",
      excluded: "manual_only",
    });
    expect(pool({ saved: manual("b"), facts })()).toEqual(["c"]);
    // Extra usage seen on one is on for both, and the earliest bonus is the allowance's own.
    const seen = [
      fact("a", { shared_key: "k", bonus_expires_at: at(9) }),
      fact("b", { shared_key: "k", bonus_expires_at: at(5), extra_usage_enabled: true }),
    ];
    const both = new AccountRules({
      registry: [row("a"), row("b")],
      harnessId: "claude",
      policy: policyOf({ skip_extra_usage: true }),
      facts: seen,
    });
    expect(both.of("a")).toMatchObject({ bonusExpiresAt: at(5), excluded: "extra_usage_enabled" });
    // A disabled alias has no say in the role or which readings apply.
    expect(rulesFor(manual("b"), [row("a"), row("b", { enabled: false })]).of("a")).toMatchObject({
      role: "auto",
      sharedWith: [],
    });
  });

  it("keeps a disabled alias's weekly reserve only while the shared registration is proven", async () => {
    const registry = [row("a"), row("b", { enabled: false })];
    const saved: Saved = {
      accounts: { a: { weekly_keep_percent: 5 }, b: { weekly_keep_percent: 20, role: "manual" } },
      skip_extra_usage: true,
      prioritize_expiring_bonus: true,
    };
    const world = {
      registry,
      saved,
      facts: [facts[0]!, { ...facts[1]!, extra_usage_enabled: true, bonus_expires_at: at(1) }],
      snapshots: [usage("b", [week(0.1)])],
    };
    // The disabled row cannot prove spare capacity, promote a bonus or select itself.
    expect(pool(world)()).toEqual(["(a)"]);
    const rules = new AccountRules({ ...world, harnessId: "claude", policy: saved });
    expect(rules.of("a")).toMatchObject({
      weeklyKeepPercent: 20,
      role: "auto",
      excluded: null,
      sharedWith: [],
      bonusExpiresAt: null,
      extraUsageEnabled: null,
    });
    expect(rules.creditThreshold("a", 1)).toBe(0.8);
    world.snapshots.push(usage("a", [week(0.85)]));
    await expect(resolve(world).run({ pinned: "a" })).rejects.toMatchObject({
      quotaRefusal: { basis: "owner_reserve", threshold: 0.8 },
    });
    expect(rotation(world)()).toBeNull();
    expect(pool({ ...world, facts: facts.slice(0, 1) })()).toEqual(["a"]);
    expect(pool({ ...world, registry: [row("a")] })()).toEqual(["a"]);
    world.snapshots = [usage("a", [week(0.7)]), usage("b", [week(1)])];
    expect(await resolve(world).run({ bound: "a" })).toBe("a");
  });

  it("rechecks a queued reviewer's automatic choice but keeps an explicit pin", async () => {
    const profile = row("a");
    const registry = [profile, row("b")];
    let policy: Saved = { skip_extra_usage: true };
    const late = facts.map((entry) => ({
      ...entry,
      extra_usage_enabled: entry.profile_id === "b",
    }));
    const rules = () => new AccountRules({ registry, harnessId: "claude", policy, facts: late });
    const check = (profilePinned: boolean) => {
      const input = {
        reviewers: [{ adapter: { id: "claude" }, profilePinned }],
      } as unknown as Parameters<typeof withReviewerFamilyGate>[0];
      const spec = {
        model_hint: "sonnet",
        credential_profile: profile,
        extra: {},
      } as HarnessRunSpec;
      return withReviewerFamilyGate(input, () => [], undefined, rules).onBeforeDispatch!(0, spec);
    };
    await expect(check(false)).rejects.toThrow("paid extra usage");
    await expect(check(true)).resolves.toBeUndefined();
    policy = manual("b");
    await expect(check(false)).rejects.toThrow("manual only");
    await expect(check(true)).resolves.toBeUndefined();
  });

  it("checks the model again after an asynchronous review lease, even on a flag adapter", async () => {
    const profile = row("a");
    const weekly = week(0.7, 48, { applies_to_models: ["sonnet"] });
    const input = {
      reviewers: [{ adapter: { id: "claude" }, profilePinned: true }],
      onBeforeDispatch: async () => {
        weekly.used_ratio = 0.85;
      },
    } as unknown as Parameters<typeof withReviewerFamilyGate>[0];
    const panel = withReviewerFamilyGate(
      input,
      () => [usage("a", [weekly])],
      undefined,
      () => new AccountRules({ registry: [profile], harnessId: "claude", policy: keep("a") }),
    );
    const spec = {
      credential_profile: profile,
      model_hint: "sonnet",
      processing: { submittedNative: "fastMode=false" },
      extra: {},
    } as HarnessRunSpec;
    await expect(panel.onBeforeDispatch!(0, spec)).rejects.toThrow("weekly reserve of 20% reached");
  });

  it("when_unavailable only counts a verified alternative that still admits the work", () => {
    const profile = row("a");
    const config = GlobalConfig.parse({
      routing: { paid_fallback: "when_unavailable" },
      credential_profiles: [profile, row("b")],
      harnesses: { claude: { profile_policy: keep("b") } },
    });
    const window = week(0.7);
    const credentials = new OrchestratorCredentials({
      config: () => ({ global: config }),
      quotaSnapshots: () => [usage("b", [window])],
      quotaAbsences: () => [],
      accountFacts: () => facts,
    } as unknown as ConstructorParameters<typeof OrchestratorCredentials>[0]);
    const check = creditPolicyCheck({
      input: { repoRoot: "." } as RunInput,
      ledger: new BudgetLedger(),
      readConfig: () => config,
      unusable: () => [],
      migrationGate: undefined,
      credentials,
      alternatives: [
        {
          adapter: { id: "claude" },
          quotaAdmission: {
            profile,
            route: "vendor_native",
            model: "sonnet",
            profileVerification: "passed",
          },
        } as RoutedAdapter,
      ],
    });
    const credit = { client: "test", harnessId: "codex", profileId: "c", payerId: "payer" };
    expect(check(credit)?.ordinaryHarnesses).toEqual(["claude"]);
    window.used_ratio = 0.85;
    expect(check(credit)).toBeUndefined();
  });

  it("are judged by the worst reading of any of them", async () => {
    // Only b's reading is known, and it is spent.
    const snapshots = [usage("b", [week(1)]), usage("c", [week(0.2)])];
    expect(pool({ snapshots })()).toEqual(["c", "a", "(b)"]);
    expect(pool({ snapshots, facts })()).toEqual(["c", "(a)", "(b)"]);
    await expect(resolve({ snapshots, facts }).run({ pinned: "a" })).rejects.toMatchObject({
      code: "subscription_window_exhausted",
      quotaRefusal: { basis: "provider_window" },
    });
    // b's current poll also shows what is left of a's reserve.
    const room = [usage("b", [week(0.2)])];
    expect(await resolve({ saved: keep("a"), snapshots: room, facts }).run({ pinned: "a" })).toBe(
      "a",
    );
  });

  it("leave a limit from before a login was replaced with that login alone", async () => {
    // b was somebody else until its login was replaced; now it is a's person. What the former
    // person used up ("unknown" since the change) says nothing about the shared allowance.
    const spent = (over: Partial<QuotaAdmissionSnapshot>) => [usage("b", [week(1)], over)];
    const former = spent({ freshness: "unknown" });
    expect(await resolve({ snapshots: former, facts }).run({ pinned: "a" })).toBe("a");
    await expect(resolve({ snapshots: former, facts }).run({ pinned: "b" })).rejects.toMatchObject({
      code: "subscription_window_exhausted",
    });
    // An old reading of the same login still counts until its window ends.
    for (const freshness of ["fresh", "stale"] as const)
      await expect(
        resolve({ snapshots: spent({ freshness }), facts }).run({ pinned: "a" }),
      ).rejects.toMatchObject({ code: "subscription_window_exhausted" });
  });

  it("reach a weekly reserve on either login's fresh reading, not only on the newest", async () => {
    // The two logins are polled apart: a's answer is two minutes older, and stricter.
    const newest = usage("b", [week(0.1)]);
    const pin = (older: QuotaAdmissionSnapshot, pinned: string) =>
      resolve({ saved: keep("b"), snapshots: [older, newest], facts }).run({ pinned });
    for (const id of ["a", "b"])
      expect(
        await refusal(pin(usage("a", [week(0.8)], { observed_at: ago(3) }), id)),
      ).toMatchObject({ quotaRefusal: { basis: "owner_reserve", usedRatio: 0.8 } });
    // Once that answer has aged, the current one decides.
    const aged = usage("a", [week(0.9)], { observed_at: ago(9), freshness: "stale" });
    expect(await pin(aged, "a")).toBe("a");
  });

  /** The accounts that successive runs take when each of them meets a usage limit. */
  const attempts = async (known?: AccountPolicyFact[]) => {
    const snapshots: QuotaAdmissionSnapshot[] = [];
    const { run } = resolve({ snapshots, facts: known });
    const taken: string[] = [];
    while (taken.length < 9) {
      const next = await run().catch((error: { code?: string }) => error.code);
      taken.push(String(next));
      if (next === "credential_pool_exhausted") break;
      // What the registry keeps of the limit in that run's own stream.
      snapshots.push(usage(String(next), [cooling], { source: "claude_rate_limit_event" }));
    }
    return taken;
  };

  it("are one capacity: their first usage limit is the last attempt spent on them", async () => {
    expect(await attempts()).toEqual(["a", "b", "c", "credential_pool_exhausted"]);
    expect(await attempts(facts)).toEqual(["a", "c", "credential_pool_exhausted"]);
  });

  it.each([
    ["the check of the whole pool", false],
    ["the check in rank order", true],
  ])(
    "keep their logins apart: a signed-out one leaves the other, by %s",
    async (_name, inOrder) => {
      const { run } = resolve(
        { ids: ["a", "b"], facts },
        {
          probeInRankOrder: inOrder,
          probe: async (profile) =>
            profile.profile_id === "a"
              ? loginStatus(profile, { availability: "unavailable", verification: "failed" })
              : loginStatus(profile),
        },
      );
      expect(await run()).toBe("b");
    },
  );

  it("keep their entitlement apart: a withheld $0 Ask takes the login that proved its own", async () => {
    const { run } = resolve(
      { ids: ["a", "b"], facts },
      {
        diagnosticGeneration: "forbidden",
        probe: async (profile) =>
          loginStatus(profile, profile.profile_id === "b" ? { verification_source: "vendor" } : {}),
      },
    );
    expect(await run()).toBe("b");
  });

  /** One attempt's rotations, with no reading on record of any limit it meets. */
  const attempt = () => {
    const registry = ["a", "b", "c"].map((id) => row(id));
    const kept = { triedProfiles: new Set<string>(), limitedProfiles: new Set<LimitedAccount>() };
    const emit = vi.fn();
    const after = (current: string, sawTypedLimit: boolean) =>
      planReactiveRotation({
        ...kept,
        currentProfile: registry.find((r) => r.profile_id === current)!,
        evidence: {
          sawTypedLimit,
          terminalNonTransientDeath: true,
          deliverableEmpty: true,
          mutationObserved: false,
          sawAgentProgress: false,
        },
        lastLimit: null,
        harnessId: "claude",
        attemptId: "a01",
        policy: policyOf({}),
        registry,
        snapshots: [],
        readyProfileIds: new Set(["a", "b", "c"]),
        model: "sonnet",
        rules: new AccountRules({ registry, harnessId: "claude", facts }),
        emit,
      })?.profile_id ?? null;
    return { after, emit };
  };

  it("rotation passes over the other login of a spent allowance, on later hops too", () => {
    const { after, emit } = attempt();
    expect(after("a", true)).toBe("c");
    expect(after("c", true)).toBeNull();
    expect(emit).toHaveBeenLastCalledWith(
      "route.profile.rotation_exhausted",
      expect.objectContaining({
        candidates: [
          expect.objectContaining({ profile_id: "a", rejected: "already_tried" }),
          expect.objectContaining({ profile_id: "b", rejected: "shared_limit" }),
          expect.objectContaining({ profile_id: "c", rejected: "current" }),
        ],
      }),
    );
  });

  it("rotation still takes the other login after a failure that spent nothing", () => {
    expect(attempt().after("a", false)).toBe("b");
  });

  it("keeps a confirmed shared limit after A is disabled, never transfers it to a replacement, and gates late proof by registration and generation", () => {
    const a = row("a");
    const b = row("b");
    const c = row("c");
    const d = row("d");
    const gen = new Map<string, number>([
      ["a", 1],
      ["b", 1],
      ["c", 1],
      ["d", 1],
    ]);
    const bindingGeneration = (_h: string, id: string) => gen.get(id) ?? 1;
    const makeRules = (registry: CredentialProfile[], currentFacts: AccountPolicyFact[]) =>
      new AccountRules({ registry, harnessId: "claude", facts: currentFacts, bindingGeneration });

    // 1. Confirmed shared limit survives disabling or deleting A after rotating A -> C.
    const limited = new Set<LimitedAccount>();
    const chosenA = selectLogin(a, bindingGeneration);
    const initialRules = makeRules([a, b, c], shared("a", "b"));
    const nextAfterA = planReactiveRotation({
      currentProfile: chosenA,
      evidence: {
        sawTypedLimit: true,
        terminalNonTransientDeath: true,
        deliverableEmpty: true,
        mutationObserved: false,
        sawAgentProgress: false,
      },
      lastLimit: null,
      harnessId: "claude",
      attemptId: "a-dis",
      policy: policyOf({}),
      registry: [a, b, c],
      snapshots: [],
      readyProfileIds: new Set(["a", "b", "c"]),
      triedProfiles: new Set<string>(),
      limitedProfiles: limited,
      model: "sonnet",
      rules: initialRules,
      emit: () => {},
    });
    expect(nextAfterA?.profile_id).toBe("c");

    // Disable A (and separately delete A) before C hits a limit: B is still blocked via shared_limit.
    const disabledRules = makeRules([row("a", { enabled: false }), b, c], shared("a", "b"));
    const deletedRules = makeRules([b, c], [fact("b", { shared_key: "one-workspace" })]);
    expect(disabledRules.sharersOf(limited)).toEqual(["b"]);
    expect(deletedRules.sharersOf(limited)).toEqual(["b"]);

    // assertPendingAssignment also refuses B even when A is disabled (B has no enabled sharedWith).
    const pendingCheck = familyMemberBlock(() => [], "claude", null, undefined, undefined, {
      pinned: false,
      rules: () => disabledRules,
    });
    expect(() =>
      assertPendingAssignment(
        { credential_profile: b, model_hint: "sonnet", extra: {} } as HarnessRunSpec,
        "sonnet",
        pendingCheck,
        limited,
      ),
    ).toThrow("shares an allowance already refused in this attempt");

    // 2. Replacing A with a different registration reusing id "a" neither transfers A's K1 to D (K2)
    // nor lets A's unconfirmed limit adopt the replacement's shared key.
    const aReplaced = row("a", { isolation_locator: "/tmp/claudexor-policy/a-replaced" });
    const replacedFacts = [
      fact("b", { shared_key: "one-workspace" }),
      fact("a", { shared_key: "other" }),
      fact("d", { shared_key: "other" }),
    ];
    expect(makeRules([aReplaced, b, d], replacedFacts).sharersOf(limited)).toEqual(["b"]);

    const unconfirmed = new Set<LimitedAccount>([makeRules([a, b], []).limitSnapshot(chosenA)]);
    expect(makeRules([aReplaced, b], shared("a", "b")).sharersOf(unconfirmed)).toEqual([]);

    // 3. Late proof is accepted only for the same registration and same finite login generation.
    gen.set("a", 2);
    expect(makeRules([a, b], shared("a", "b")).sharersOf(unconfirmed)).toEqual([]);
    gen.set("a", Number.NaN);
    expect(makeRules([a, b], shared("a", "b")).sharersOf(unconfirmed)).toEqual([]);
    gen.set("a", 1);
    expect(
      makeRules([row("a", { enabled: false }), b], shared("a", "b")).sharersOf(unconfirmed),
    ).toEqual(["b"]);
  });

  it("are refused together where a prepared send is checked, after the choice was made", async () => {
    const registry = ["a", "b", "c"].map((id) => row(id));
    const snapshots = [usage("b", [fiveHours(1)])];
    const rules = (known?: AccountPolicyFact[]) =>
      new AccountRules({ registry, harnessId: "claude", facts: known });
    /** The run's own check, then the one before a reviewer's dispatch. */
    const refusedAt = async (id: string, known?: AccountPolicyFact[]) => {
      const profile = registry.find((r) => r.profile_id === id)!;
      const own = familyMemberBlock(
        (subject) => rules(known).readings(snapshots, subject),
        "claude",
        null,
      )(profile, "sonnet");
      const { onBeforeDispatch } = withReviewerFamilyGate(
        { reviewers: [{ adapter: { id: "claude" } }] } as unknown as Parameters<
          typeof withReviewerFamilyGate
        >[0],
        () => snapshots,
        undefined,
        () => rules(known),
      );
      const spec = { credential_profile: profile, model_hint: "sonnet", extra: {} };
      const reviewer = await Promise.resolve(
        onBeforeDispatch!(0, spec as unknown as HarnessRunSpec),
      ).then(
        () => null,
        (error: { code?: string }) => error.code,
      );
      return [own?.code ?? null, reviewer];
    };
    const spent = "subscription_window_exhausted";
    expect(await refusedAt("b")).toEqual([spent, spent]);
    expect(await refusedAt("a")).toEqual([null, null]);
    expect(await refusedAt("a", facts)).toEqual([spent, spent]);
    expect(await refusedAt("c", facts)).toEqual([null, null]);
  });

  it("stay separate without a proof, or on another program's proof", () => {
    const saved = manual("b");
    const elsewhere = facts.map((f) => ({ ...f, harness_id: "codex" }));
    const alone = [fact("a", { shared_key: "one" }), fact("b", { shared_key: "two" })];
    for (const known of [undefined, [], elsewhere, alone, facts.slice(0, 1)])
      expect(pool({ saved, facts: known })()).toEqual(["a", "c"]);
  });
});

describe("a thread's binding", () => {
  const snapshots = [usage("a", [week(0.5)]), usage("b", [week(0.1)])];
  const bound = async (world: World) => {
    const { run, events } = resolve({ ids: ["a", "b"], snapshots, ...world });
    const account = await run({ bound: "a" });
    const left = events.find((event) => event.type === "route.account.lane_switch");
    return [account, left?.payload["reason"] ?? null];
  };

  it("holds while its account may still take new work", async () => {
    const stays = ["a", null];
    expect(await bound({})).toEqual(stays);
    expect(await bound({ saved: { accounts: { a: { role: "reserve" } } } })).toEqual(stays);
    expect(await bound({ saved: { skip_extra_usage: true } })).toEqual(stays);
    expect(await bound({ saved: { skip_extra_usage: true }, facts: [paid("a", false)] })).toEqual(
      stays,
    );
    expect(await bound({ saved: keep("a", 40) })).toEqual(stays);
    // An expiring bonus elsewhere orders new choices, never an existing binding.
    expect(
      await bound({ saved: { prioritize_expiring_bonus: true }, facts: [bonus("b", 1)] }),
    ).toEqual(stays);
  });

  it.each<[string, World, string]>([
    ["manual", { saved: manual("a") }, "manual only"],
    [
      "paid extra usage under the switch",
      { saved: { skip_extra_usage: true }, facts: [paid("a")] },
      "paid extra usage is on",
    ],
    ["a reached weekly reserve", { saved: keep("a", 50) }, "weekly reserve of 50% reached"],
    [
      "an unknown week",
      { saved: keep("a"), snapshots: snapshots.slice(1) },
      "current weekly usage is unknown",
    ],
    [
      "a rule on the other name of its allowance",
      { ids: ["a", "b", "x"], saved: manual("x"), facts: shared("a", "x") },
      "manual only",
    ],
  ])("ends at the next assignment on %s", async (_name, world, reason) => {
    expect(await bound(world)).toEqual([
      "b",
      expect.stringContaining(`held back by account settings: ${reason}`),
    ]);
  });

  it("lets an active provider block outrank a personal weekly reserve in bound, pinned and exhausted resolution", async () => {
    const bothBlocked = [usage("a", [week(0.85, 48), cooling]), usage("b", [week(0.1)])];
    // Bound thread row: active provider cooldown speaks instead of the personal weekly reserve.
    expect(await bound({ saved: keep("a"), snapshots: bothBlocked })).toEqual([
      "b",
      `quota window exhausted (resets ${at(1)})`,
    ]);
    // Manual exclusion still takes precedence over quota.
    expect(
      await bound({
        saved: { accounts: { a: { role: "manual", weekly_keep_percent: 20 } } },
        snapshots: bothBlocked,
      }),
    ).toEqual(["b", expect.stringContaining("held back by account settings: manual only")]);

    // Pinned account: provider block controls basis, reset and event (no weekly_keep_percent on event).
    const pinned = resolve({ ids: ["a"], saved: keep("a"), snapshots: bothBlocked.slice(0, 1) });
    const pinnedErr = await refusal(pinned.run({ pinned: "a" }));
    expect(pinnedErr).toMatchObject({
      code: "subscription_window_exhausted",
      resetsAt: at(1),
      quotaRefusal: { basis: "provider_cooldown", constraintId: "cooldown" },
    });
    expect(pinned.events[0]?.payload).toMatchObject({
      basis: "provider_cooldown",
      resets_at: at(1),
    });
    expect(pinned.events[0]?.payload).not.toHaveProperty("weekly_keep_percent");

    // Exhausted pool: terminal matches provider block's reset and does not blame personal reserve in heldAccounts.
    const poolOnly = resolve({ ids: ["a"], saved: keep("a"), snapshots: bothBlocked.slice(0, 1) });
    const poolErr = await refusal(poolOnly.run());
    expect(poolErr).toMatchObject({
      code: "credential_pool_exhausted",
      resetsAt: at(1),
      problem: { context: { poolCauses: ["quota"], resetsAt: at(1) } },
    });
    expect(
      (poolErr as { problem?: { context?: Record<string, unknown> } }).problem?.context,
    ).not.toHaveProperty("heldAccounts");
    expect(passedOver(poolErr)).toEqual(["a: cooldown"]);
  });
});

describe("native credits and the rules", () => {
  const codex = (id: string) => row(id, { harness_id: "codex" });
  /** Two logins of one proven Codex allowance. */
  const oneAllowance = shared("a", "b").map((known) => ({ ...known, harness_id: "codex" }));
  const spent = (id: string, used = 1) =>
    usage(id, [week(used)], {
      subject: { ...usage(id, []).subject, harness: "codex" },
      source: "codex_app_server",
    });
  /** The account whose credits were chosen, with every included allowance as given. */
  const credits = async (
    saved: Saved,
    snapshots: QuotaAdmissionSnapshot[],
    {
      pinned,
      approved = ["a", "b"],
      facts,
    }: { pinned?: string; approved?: string[]; facts?: AccountPolicyFact[] } = {},
  ) => {
    const onCreditSelected = vi.fn();
    const { run } = resolve(
      { registry: [codex("a"), codex("b")], saved, snapshots, facts },
      {
        harnessId: "codex",
        creditAdmission: ({ profile_id: profileId }) =>
          approved.includes(profileId)
            ? { client: "test", harnessId: "codex", profileId, payerId: `payer-${profileId}` }
            : undefined,
        onCreditSelected,
      },
    );
    return run({ pinned }).then(
      (id) => (onCreditSelected.mock.calls.length ? `credits of ${id}` : id),
      (error: { code: string }) => error.code,
    );
  };
  const bothSpent = [spent("a"), spent("b")];

  it("keeps the off-list Claude binding through an ordinary hop and a paid hop", () => {
    const bound = row("b");
    const triedProfiles = new Set<string>();
    const hop = (currentProfile: CredentialProfile) =>
      planReactiveRotation({
        harnessId: "claude",
        registry: [bound, row("a"), row("c")],
        currentProfile,
        policy: policyOf({ rotation_eligible: ["a", "c"] }),
        snapshots: [usage("c", [week(1)])],
        readyProfileIds: new Set(["a", "c"]),
        triedProfiles,
        attemptId: "one",
        lastLimit: null,
        evidence: {
          sawTypedLimit: true,
          terminalNonTransientDeath: true,
          deliverableEmpty: true,
          mutationObserved: false,
          sawAgentProgress: false,
        },
        creditAdmission: (candidate) => {
          expect(AccountRules.creditBinding(candidate)).toBe(bound);
          return { client: "test", harnessId: "claude", profileId: "c", payerId: "payer" };
        },
        emit: () => {},
      });
    const ordinary = hop(selectLogin(bound, undefined, { binding: bound }));
    expect(ordinary?.profile_id).toBe("a");
    const paid = hop(ordinary!);
    expect(paid?.profile_id).toBe("c");
    expect(AccountRules.creditBinding(paid)).toBe(bound);
  });

  it("a typed limit excludes the same allowance even from a separately approved paid hop", () => {
    const registry = [codex("a"), codex("b")];
    const pick = (facts: AccountPolicyFact[]) =>
      planReactiveRotation({
        registry,
        harnessId: "codex",
        currentProfile: registry[0]!,
        snapshots: bothSpent,
        policy: policyOf({}),
        rules: new AccountRules({ registry, harnessId: "codex", facts }),
        readyProfileIds: new Set(["b"]),
        triedProfiles: new Set(),
        attemptId: "one",
        lastLimit: null,
        evidence: {
          sawTypedLimit: true,
          terminalNonTransientDeath: true,
          deliverableEmpty: true,
          mutationObserved: false,
          sawAgentProgress: false,
        },
        creditAdmission: () => ({
          client: "test",
          harnessId: "codex",
          profileId: "b",
          payerId: "own",
        }),
        emit: () => {},
      });
    expect(pick([])?.profile_id).toBe("b");
    expect(pick(oneAllowance)).toBeNull();
  });

  it("never spend money to get past a weekly reserve, pinned or not", async () => {
    expect(await credits({}, bothSpent)).toBe("credits of a");
    expect(await credits(keep("a"), bothSpent, { pinned: "a" })).toBe(
      "subscription_window_exhausted",
    );
    // b still holds included usage that only the owner's reserve keeps back.
    expect(await credits(keep("b"), [spent("a"), spent("b", 0.9)])).toBe(
      "credential_pool_exhausted",
    );
    // Both allowances are gone: a's credits serve, those of the protected account never do.
    expect(await credits(keep("a"), bothSpent)).toBe("credits of b");
  });

  it("keeps the credit decision for a 100% weekly reserve with and without a spent window", async () => {
    expect(await credits(keep("a", 100), [spent("a", 0), spent("b")])).toBe(
      "credential_pool_exhausted",
    );
    expect(await credits(keep("a", 100), bothSpent)).toBe("credits of b");
    expect(await credits(keep("a", 100), bothSpent, { pinned: "a" })).toBe(
      "subscription_window_exhausted",
    );
  });

  it("leave a manual account alone and use a reserve last", async () => {
    expect(await credits(manual("a"), bothSpent)).toBe("credits of b");
    expect(await credits({ accounts: { a: { role: "reserve" } } }, bothSpent)).toBe("credits of b");
    // An included allowance of a reserve comes before anyone's money.
    expect(
      await credits({ accounts: { b: { role: "reserve" } } }, [spent("a"), spent("b", 0.1)]),
    ).toBe("b");
  });

  it("stay each login's own consent on a shared allowance, under its common rules", async () => {
    // Only a's window was read as spent, which speaks for b too; only b's credits are approved.
    const facts = oneAllowance;
    const onlyA = [spent("a")];
    expect(await credits({}, onlyA, { approved: ["b"] })).toBe("b");
    expect(await credits({}, onlyA, { approved: ["b"], facts })).toBe("credits of b");
    expect(await credits({}, onlyA, { approved: [], facts })).toBe("credential_pool_exhausted");
    expect(await credits({}, onlyA, { approved: ["b"], facts, pinned: "a" })).toBe(
      "subscription_window_exhausted",
    );
    // A reserve saved for one name holds for the other's credits.
    expect(await credits(keep("a"), onlyA, { approved: ["b"], facts })).toBe(
      "credential_pool_exhausted",
    );
  });
});
