/**
 * #318 coherent refusal attribution: a provider block and the owner's reserve
 * can sit on different windows of one account. The refusal's basis, window,
 * usage and recheck time always describe the same controlling evidence (a
 * provider block outranks the reserve); nothing is assembled from unrelated
 * windows or from another candidate. Admission itself is unchanged.
 */
import { describe, expect, it } from "vitest";
import type {
  CredentialProfile,
  QuotaConstraint,
  QuotaRefusal,
  QuotaSnapshot,
} from "@claudexor/schema";
import { resolveAccountForRun } from "./account-resolution.js";
import { rankAccountPool } from "./account-pool.js";
import { unanimousDeclaredFailure } from "./candidateEvidence.js";
import { profileQuotaBlock } from "./credential-cooldown.js";
import { preflightDefaultSubject } from "./credential-preflight.js";
import { reserveActions } from "./quota-refusal-scope.js";
import type { DeclaredFailure } from "./runTerminalResults.js";

const in1h = new Date(Date.now() + 3600_000).toISOString();
const in2h = new Date(Date.now() + 7200_000).toISOString();
const in3d = new Date(Date.now() + 3 * 86_400_000).toISOString();

const row = (profileId: string): CredentialProfile => ({
  profile_id: profileId,
  harness_id: "claude",
  display_name: profileId,
  credential_kind: "config_dir_login",
  isolation_locator: `/tmp/claudexor-coherence/${profileId}`,
  secret_ref: null,
  enabled: true,
  created_at: null,
});

const window = (over: Partial<QuotaConstraint> & { id: string }): QuotaConstraint => ({
  label: over.id,
  used_ratio: null,
  window_seconds: null,
  resets_at: null,
  cooldown_until: null,
  ...over,
});

const snapshot = (subjectId: string | null, constraints: QuotaConstraint[]): QuotaSnapshot => ({
  subject: {
    harness: "claude",
    credential_route: "vendor_native",
    plan_label: null,
    subject_id: subjectId,
  },
  source: "claude_oauth_usage",
  observed_at: new Date().toISOString(),
  freshness: "fresh",
  constraints,
});

// The reviewer's shape: the reserve window resets in one hour, the provider
// cooldown on another window lasts two hours.
const mixed = (subjectId: string | null) =>
  snapshot(subjectId, [
    window({ id: "seven_day", used_ratio: 0.95, resets_at: in1h, window_seconds: 604_800 }),
    window({ id: "cooldown", cooldown_until: in2h }),
  ]);

async function pinnedRefusal(snapshots: QuotaSnapshot[]) {
  const events: Array<{ type: string; payload: Record<string, unknown> }> = [];
  const error = await resolveAccountForRun({
    harnessId: "claude",
    registry: [row("a")],
    policy: { limit_action: "fail", rotation_eligible: [], headroom_threshold: 0.9 },
    snapshots,
    quota: { snapshots: [], absences: [] },
    unusable: [],
    probe: undefined,
    pinnedProfile: row("a"),
    boundProfileId: null,
    threadId: null,
    model: null,
    defaultRoute: "local_session",
    nativeCredentialsDisabled: false,
    authPreference: "subscription",
    notePoolApiKeyRoute: () => undefined,
    emit: (type, payload) => events.push({ type, payload }),
  }).catch((e: unknown) => e as Record<string, unknown>);
  const event = events.find((e) => e.type === "route.profile.headroom_exceeded")?.payload;
  return { error, event };
}

describe("one snapshot blocking on several windows", () => {
  const spentLater = window({ id: "five_hour", used_ratio: 1, resets_at: in2h });
  const coolingSooner = window({ id: "cooldown", cooldown_until: in1h });

  const cooling = { blocked: true, constraint_id: "cooldown", resets_at: in1h, kind: "cooldown" };
  it.each([
    ["spent window listed first", [spentLater, coolingSooner], cooling],
    ["cooldown listed first", [coolingSooner, spentLater], cooling],
    [
      "spent window only",
      [spentLater],
      { blocked: true, constraint_id: "five_hour", resets_at: in2h, kind: "exhausted" },
    ],
  ] as const)("names the earliest recheck window and its own kind (%s)", (_, windows, expected) => {
    expect(
      profileQuotaBlock([snapshot("a", [...windows])], "claude", "a", "local_session"),
    ).toEqual(expected);
  });
});

describe("provider block and owner reserve on different windows", () => {
  it("the pinned refusal, its event and its problem describe the provider block only", async () => {
    const { error, event } = await pinnedRefusal([mixed("a")]);
    expect(error).toMatchObject({
      code: "subscription_window_exhausted",
      resetsAt: in2h,
      quotaRefusal: {
        basis: "provider_cooldown",
        constraintId: "cooldown",
        // The reserve window's 95% belongs to another window: not attached.
        usedRatio: null,
        threshold: 0.9,
      },
      problem: { context: { constraint_id: "cooldown", refusal_basis: "provider_cooldown" } },
    });
    expect(event).toMatchObject({
      constraint_id: "cooldown",
      used_ratio: null,
      resets_at: in2h,
      basis: "provider_cooldown",
    });
  });

  it("the pool verdict pairs the provider basis with the provider block's recheck time", () => {
    const [candidate] = rankAccountPool({
      registry: [row("a")],
      harnessId: "claude",
      snapshots: [mixed("a")],
      readyProfileIds: new Set(["a"]),
      headroomThreshold: 0.9,
    });
    expect(candidate?.verdict).toEqual({
      kind: "exhausted",
      resets_at: in2h,
      basis: "provider_cooldown",
    });
  });

  it("the default-subject preflight event has one controlling window", () => {
    const events: Array<Record<string, unknown>> = [];
    // The default subject's own block with no alternative refuses typed; its
    // recheck time is the same provider block the event names.
    expect(() =>
      preflightDefaultSubject({
        harnessId: "claude",
        policy: { limit_action: "rotate", rotation_eligible: [], headroom_threshold: 0.9 },
        registry: [],
        snapshots: [mixed(null)],
        readyProfileIds: new Set(),
        defaultRoute: "local_session",
        emit: (_, payload) => events.push(payload as Record<string, unknown>),
      }),
    ).toThrowError(expect.objectContaining({ code: "credential_pool_exhausted", resetsAt: in2h }));
    expect(events[0]).toMatchObject({
      constraint_id: "cooldown",
      used_ratio: null,
      resets_at: in2h,
      basis: "provider_cooldown",
    });
  });

  it("a successful default rotation keeps the provider window from preflight", () => {
    const events: Array<[string, Record<string, unknown>]> = [];
    preflightDefaultSubject({
      harnessId: "claude",
      policy: { limit_action: "rotate", rotation_eligible: [], headroom_threshold: 0.9 },
      registry: [row("a")],
      snapshots: [mixed(null)],
      readyProfileIds: new Set(["a"]),
      defaultRoute: "local_session",
      emit: (type, payload) => events.push([type, payload]),
    });
    const evidence = { constraint_id: "cooldown", used_ratio: null, resets_at: in2h };
    expect(events).toMatchObject([
      ["route.profile.headroom_exceeded", evidence],
      ["route.profile.rotated", { ...evidence, to_profile_id: "a" }],
    ]);
  });

  it("the same window blocking and breaching keeps its own usage", async () => {
    const same = snapshot("a", [window({ id: "five_hour", used_ratio: 1, resets_at: in1h })]);
    const { error, event } = await pinnedRefusal([same]);
    expect(error).toMatchObject({
      resetsAt: in1h,
      quotaRefusal: { basis: "provider_window", constraintId: "five_hour", usedRatio: 1 },
    });
    expect(event).toMatchObject({ constraint_id: "five_hour", used_ratio: 1, resets_at: in1h });
  });
});

describe("a provider-spent window with an unknown reset after a softer reserve", () => {
  it("uses the owner reserve only until a provider-spent window takes precedence", async () => {
    const reserve = window({ id: "seven_day", used_ratio: 0.92, resets_at: in3d });
    const alone = await pinnedRefusal([snapshot("a", [{ ...reserve }])]);
    expect(alone.error).toMatchObject({
      resetsAt: in3d,
      quotaRefusal: { basis: "owner_reserve", constraintId: "seven_day", usedRatio: 0.92 },
    });
    expect(alone.event).toMatchObject({
      basis: "owner_reserve",
      constraint_id: "seven_day",
      used_ratio: 0.92,
      resets_at: in3d,
    });
    const { error, event } = await pinnedRefusal([
      snapshot("a", [
        reserve,
        window({ id: "weekly_scoped:Opus", used_ratio: 1, resets_at: null }),
      ]),
    ]);
    expect(error).toMatchObject({
      code: "subscription_window_exhausted",
      resetsAt: null,
      quotaRefusal: { basis: "provider_window", constraintId: "weekly_scoped:Opus", usedRatio: 1 },
    });
    expect(String((error as unknown as Error).message)).not.toContain("reserve");
    expect(event).toMatchObject({ basis: "provider_window", resets_at: null, used_ratio: 1 });
  });
});

describe("multi-candidate reduction keeps only shared refusal details", () => {
  const limited = (quotaRefusal: QuotaRefusal, resetsAt: string | null) => ({
    declaredFailure: {
      category: "harness_unavailable",
      code: "subscription_window_exhausted",
      resetsAt,
      quotaRefusal,
    } satisfies DeclaredFailure,
  });

  it("does not diagnose an unread week when measured reserves disagree", () => {
    const basis = "owner_reserve";
    const failure = unanimousDeclaredFailure([
      limited({ basis, constraintId: "five_hour", usedRatio: 0.95, threshold: 0.9 }, null),
      limited({ basis, constraintId: "seven_day", usedRatio: 0.85, threshold: 0.8 }, in1h),
    ]);
    expect(failure?.quotaRefusal).toMatchObject({ constraintId: null, usedRatio: null });
    expect(reserveActions(failure?.quotaRefusal, failure?.resetsAt)[0]).toMatch(
      /if .*weekly usage/i,
    );
  });

  it.each([
    ["five_hour", "five_hour"],
    ["weekly", null],
  ] as const)(
    "reports the later provider reset and only a shared window (%s on the later try)",
    (laterWindow, sharedWindow) => {
      const shared = {
        basis: "provider_cooldown",
        constraintId: "five_hour",
        usedRatio: null,
        threshold: null,
      } as const;
      expect(
        unanimousDeclaredFailure([
          limited(shared, in1h),
          limited({ ...shared, constraintId: laterWindow }, in2h),
        ]),
      ).toMatchObject({ resetsAt: in2h, quotaRefusal: { ...shared, constraintId: sharedWindow } });
    },
  );

  it.each([
    ["constraintId", "weekly"],
    ["usedRatio", 0.97],
    ["threshold", 0.85],
  ] as const)("drops only a differing %s and keeps the later reset", (field, different) => {
    const shared: QuotaRefusal = {
      basis: "owner_reserve",
      constraintId: "five_hour",
      usedRatio: 0.95,
      threshold: 0.9,
    };
    const earlier = limited(shared, in1h);
    const later = limited({ ...shared, [field]: different }, in2h);
    expect(unanimousDeclaredFailure([earlier, later])).toMatchObject({
      resetsAt: in2h,
      quotaRefusal: { ...shared, [field]: null },
    });
  });
});
