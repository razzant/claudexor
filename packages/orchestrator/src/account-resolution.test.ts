/**
 * The account-resolution owner's ladder predicate (INV-135 unified account
 * model): the legacy default-subject ladder serves ONLY harnesses with no
 * REGISTERED subscription rows. A harness whose rows are all DISABLED must
 * refuse typed (or take the disclosed paid route) — never silently spawn back
 * into the same account through the default store the owner just toggled off.
 */
import { describe, expect, it, vi } from "vitest";
import {
  REOPENING_UNKNOWN_COOLDOWN_ID,
  CredentialProfile,
  type CredentialProfileStatus,
  type QuotaConstraint,
  type QuotaSnapshot,
} from "@claudexor/schema";
import { resolveAccountForRun, type AccountResolutionContext } from "./account-resolution.js";
import { credentialStreamRefusal } from "./credential-differential.js";
import { poolMemberEvidence, poolRefusalRows } from "./credential-cooldown.js";
import { poolExhaustionCandidates } from "./account-admission-refusal.js";
import { classifyStatusError } from "./transientClassify.js";

function profileRow(overrides: Partial<CredentialProfile> = {}): CredentialProfile {
  return {
    profile_id: "claude-default",
    harness_id: "claude",
    display_name: "claude default login",
    credential_kind: "config_dir_login",
    isolation_locator: "/tmp/claudexor-test/native/claude/default",
    secret_ref: null,
    enabled: true,
    created_at: null,
    ...overrides,
  };
}

function ctx(overrides: Partial<AccountResolutionContext> = {}): AccountResolutionContext & {
  events: Array<{ type: string; payload: Record<string, unknown> }>;
  apiKeyRouteNoted: () => boolean;
} {
  const events: Array<{ type: string; payload: Record<string, unknown> }> = [];
  let noted = false;
  return {
    harnessId: "claude",
    registry: [],
    policy: { limit_action: "fail", rotation_eligible: [], headroom_threshold: 0.9 },
    snapshots: [],
    quota: { snapshots: [], absences: [] },
    unusable: [],
    probe: async (profile) => ({
      profile_id: profile.profile_id,
      harness_id: profile.harness_id,
      availability: "available",
      verification: "passed",
      verification_source: "local_store",
      detail: "test probe",
      last_verified_at: null,
    }),
    pinnedProfile: null,
    boundProfileId: null,
    threadId: null,
    model: null,
    defaultRoute: "local_session",
    nativeCredentialsDisabled: false,
    authPreference: "subscription",
    notePoolApiKeyRoute: () => {
      noted = true;
    },
    emit: (type, payload) => events.push({ type, payload }),
    ...overrides,
    events,
    apiKeyRouteNoted: () => noted,
  };
}

describe("pool sign-in evidence", () => {
  const logout = (observed_at: string): AccountResolutionContext["quota"] => ({
    snapshots: [],
    absences: [
      {
        subject: {
          harness: "claude",
          subject_id: "a",
          credential_route: "vendor_native",
          plan_label: null,
        },
        reason: "auth_revoked",
        observed_at,
        detail: "revoked",
      },
    ],
  });

  it.each([
    ["2026-08-01T00:00:01Z", "required"],
    ["2026-08-01T00:00:00Z", "unknown"],
    ["2026-07-31T23:59:59Z", "unknown"],
  ] as const)(
    "compares the poller's logout at %s with a failed local check",
    async (observed_at, state) => {
      const context = ctx({
        registry: [profileRow({ profile_id: "a" })],
        quota: logout(observed_at),
        unusable: [
          {
            harness_id: "claude",
            profile_id: "a",
            model: null,
            detail: null,
            code: "verification_failed",
            source: "local_probe",
            observed_at: "2026-08-01T00:00:00Z",
            expires_at: "2099-01-01T00:00:00Z",
          },
        ],
      });
      await expect(resolveAccountForRun(context)).rejects.toHaveProperty(
        "problem.context.signInAccounts",
        [{ credentialProfileId: "a", state }],
      );
    },
  );

  it.each([
    ["auth_revoked", "attempt_stream", "auth", "required"],
    ["verification_failed", "local_probe", "unavailable", "unknown"],
  ] as const)(
    "names only the login for %s, never a stored OAuth token",
    async (code, source, cause, state) => {
      const registry = [
        profileRow({ profile_id: "native" }),
        profileRow({
          profile_id: "stored",
          credential_kind: "oauth_token",
          isolation_locator: null,
          secret_ref: "claude_oauth:stored",
        }),
      ];
      const error = await resolveAccountForRun(
        ctx({
          registry,
          unusable: registry.map(({ profile_id, harness_id }) => ({
            profile_id,
            harness_id,
            model: null,
            code,
            source,
            detail: null,
            observed_at: "2026-01-01T00:00:00Z",
            expires_at: "2099-01-01T00:00:00Z",
          })),
        }),
      ).catch((e: unknown) => e);
      expect(error).toHaveProperty("problem.context.poolCauses", [cause]);
      expect(error).toHaveProperty("problem.context.signInAccounts", [
        { credentialProfileId: "native", state },
      ]);
    },
  );

  it("keeps missing status unknown even when an old window is spent", () => {
    const row = profileRow({ profile_id: "a" });
    const [candidate] = poolExhaustionCandidates(ctx({ registry: [row] }), new Set(), []);
    expect(candidate).toMatchObject({ rejected: "not_ready", signIn: "unknown" });
    expect(poolMemberEvidence({ ...candidate!, cooldown: { resets_at: null } })).toBe(false);
  });

  it("keeps a newer location refusal ahead of a poller's older logout", async () => {
    const row = profileRow({ profile_id: "a" });
    const error = await resolveAccountForRun(
      ctx({
        registry: [row],
        quota: logout("2026-08-01T00:00:00Z"),
        probe: async () => ({
          profile_id: "a",
          harness_id: "claude",
          availability: "available",
          verification: "failed",
          verification_reason: "unsupported_location",
          verification_source: "vendor",
          last_verified_at: "2026-08-02T00:00:00Z",
        }),
      }),
    ).catch((e: unknown) => e);
    expect(error).toHaveProperty("problem.context.poolCauses", ["unavailable"]);
    expect(error).not.toHaveProperty("problem.context.signInAccounts");
  });

  it.each([
    ["unavailable", "not_run", "local_store", "required"],
    ["available", "failed", "local_store", "required"],
    ["available", "failed", "vendor", "required"],
    ["unavailable", "failed", "vendor", "required"],
    ["unavailable", "failed", "local_store", "unknown"],
    ["unknown", "not_run", "local_store", "unknown"],
    ["available", "not_run", "local_store", "unknown"],
    ["available", "failed", "vendor", null],
  ] as const)(
    "classifies %s/%s/%s as %s",
    async (availability, verification, verification_source, state) => {
      const row = profileRow({ profile_id: "a" });
      const status: CredentialProfileStatus = {
        profile_id: "a",
        harness_id: "claude",
        last_verified_at: null,
        availability,
        verification,
        verification_source,
        ...(state === null ? { verification_reason: "unsupported_location" } : {}),
      };
      const error = await resolveAccountForRun(
        ctx({ registry: [row], probe: async () => status }),
      ).catch((e: unknown) => e);
      expect(error).toHaveProperty("problem.context.poolCauses", [
        state === "required" ? "auth" : "unavailable",
      ]);
      if (state === null) expect(error).not.toHaveProperty("problem.context.signInAccounts");
      else
        expect(error).toHaveProperty("problem.context.signInAccounts", [
          { credentialProfileId: "a", state },
        ]);
      expect(poolMemberEvidence(poolRefusalRows(error)![0]!)).toBe(false);
    },
  );
});

describe("account credits are an explicit, last same-model native tier", () => {
  const native = (id: string) => profileRow({ profile_id: id, harness_id: "codex" });
  const a = native("a");
  const b = native("b");
  const spent = (id: string, constraint: Partial<QuotaConstraint> = {}): QuotaSnapshot => ({
    subject: {
      harness: "codex",
      credential_route: "vendor_native",
      plan_label: null,
      subject_id: id,
    },
    source: "codex_app_server",
    freshness: "fresh",
    observed_at: new Date().toISOString(),
    constraints: [
      {
        id: "codex:primary",
        label: "Included",
        used_ratio: 1,
        window_seconds: 3600,
        resets_at: new Date(Date.now() + 3_600_000).toISOString(),
        cooldown_until: null,
        applies_to_request_kinds: ["text", "image"],
        ...constraint,
      },
    ],
  });
  const testContext = (snapshots = [spent("a")]) => {
    const onCreditSelected = vi.fn();
    const creditAdmission = vi.fn((profile: CredentialProfile) => ({
      client: "test",
      profileId: profile.profile_id,
      payerId: `payer-${profile.profile_id}`,
      harnessId: "codex",
    }));
    return ctx({
      harnessId: "codex",
      registry: [a, b],
      snapshots,
      quota: { snapshots, absences: [] },
      model: "m1",
      policy: { limit_action: "auto", rotation_eligible: [], headroom_threshold: 1 },
      boundProfileId: "a",
      creditAdmission,
      onCreditSelected,
    });
  };

  it("exhausted bound payer yields to an ordinary sibling, even when marked and without a quota read", async () => {
    const c = testContext();
    c.refusals = [
      {
        harness_id: "codex",
        profile_id: "b",
        requested_model: "m1",
        observed_at: new Date().toISOString(),
        expires_at: new Date(Date.now() + 60_000).toISOString(),
      },
    ];
    expect(await resolveAccountForRun(c)).toBe(b);
    expect(c.creditAdmission).not.toHaveBeenCalled();
    expect(c.onCreditSelected).not.toHaveBeenCalled();
    expect(c.events).toContainEqual(expect.objectContaining({ type: "route.account.lane_switch" }));
  });

  it("keeps the winning paid bound payer and records exhaustion without inventing headroom", async () => {
    const c = testContext([spent("a"), spent("b")]);
    expect(await resolveAccountForRun(c)).toBe(a);
    expect(c.onCreditSelected).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ profileId: "a" }),
    );
    expect(c.events).toContainEqual({
      type: "route.account.pool_selected",
      payload: { harness_id: "codex", profile_id: "a", quota: "exhausted" },
    });
    expect(c.snapshots[0]?.constraints[0]?.used_ratio).toBe(1);
  });

  it("a strict paid pin never rotates, and old or image callers cannot lift its refusal", async () => {
    const c = testContext();
    c.pinnedProfile = a;
    expect(await resolveAccountForRun(c)).toBe(a);
    expect(c.onCreditSelected).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ profileId: "a" }),
    );
    await expect(resolveAccountForRun({ ...c, requestKind: "image" })).rejects.toMatchObject({
      code: "subscription_window_exhausted",
    });
    await expect(resolveAccountForRun({ ...c, creditAdmission: undefined })).rejects.toMatchObject({
      code: "subscription_window_exhausted",
    });
    expect(c.onCreditSelected).toHaveBeenCalledTimes(1);
  });

  it("never promotes an owner reserve or live provider cooldown to a credit selection", async () => {
    const c = testContext([
      spent("a", { used_ratio: null, cooldown_until: new Date(Date.now() + 60_000).toISOString() }),
    ]);
    c.pinnedProfile = a;
    await expect(resolveAccountForRun(c)).rejects.toMatchObject({
      quotaRefusal: { basis: "provider_cooldown" },
    });
    const reserve = testContext([spent("a", { used_ratio: 0.9 })]);
    reserve.pinnedProfile = a;
    reserve.policy.headroom_threshold = 0.85;
    await expect(resolveAccountForRun(reserve)).rejects.toMatchObject({
      quotaRefusal: { basis: "owner_reserve" },
    });
    expect(c.creditAdmission).not.toHaveBeenCalled();
    expect(reserve.creditAdmission).not.toHaveBeenCalled();
  });
});

describe("resolveAccountForRun pool terminal evidence (#558)", () => {
  const LATER = "2099-06-01T00:00:00.000Z";
  const FUTURE = "2099-01-01T00:05:00.000Z";
  const quotaRead = (
    source: QuotaSnapshot["source"],
    constraint: Partial<QuotaConstraint> & { id: string },
  ): QuotaSnapshot => ({
    subject: {
      harness: "codex",
      credential_route: "vendor_native",
      plan_label: null,
      subject_id: "a",
    },
    constraints: [
      {
        label: constraint.id,
        used_ratio: null,
        window_seconds: null,
        resets_at: null,
        cooldown_until: null,
        ...constraint,
      },
    ],
    source,
    observed_at: new Date().toISOString(),
    freshness: "fresh",
  });
  const reserve = (resets_at: string | null) =>
    quotaRead("codex_app_server", { id: "primary", used_ratio: 0.95, resets_at });
  const refusal = quotaRead("codex_rollout", {
    id: REOPENING_UNKNOWN_COOLDOWN_ID,
    cooldown_until: FUTURE,
  });
  const pool = (snapshots: QuotaSnapshot[]) =>
    ctx({
      harnessId: "codex",
      registry: [profileRow({ profile_id: "a", harness_id: "codex" })],
      snapshots,
      quota: { snapshots, absences: [] },
    });

  it.each(["text", "image"] as const)(
    "limits only the bound AGY model and operation (%s)",
    async (requestKind) => {
      const account = profileRow({ harness_id: "agy", profile_id: "fixture" });
      const cooldown = quotaRead("agy_rate_limit", {
        id: "cooldown:prefix:claude-",
        applies_to_model_prefixes: ["claude-"],
        applies_to_request_kinds: [requestKind],
        cooldown_until: FUTURE,
      });
      const snapshots = [
        { ...cooldown, subject: { ...cooldown.subject, harness: "agy", subject_id: "fixture" } },
      ];
      const resolve = (model: string, kind: "text" | "image") =>
        resolveAccountForRun(
          ctx({
            harnessId: "agy",
            registry: [account],
            boundProfileId: "fixture",
            model,
            requestKind: kind,
            snapshots,
            quota: { snapshots, absences: [] },
          }),
        );
      await expect(resolve("claude-opus-future", requestKind)).rejects.toMatchObject({
        code: "credential_pool_exhausted",
        problem: {
          context: {
            model: "claude-opus-future",
            requestKind,
            subject: { harness: "agy", profile_id: "fixture" },
          },
        },
      });
      await expect(resolve("gemini-4-carbon-high", requestKind)).resolves.toMatchObject({
        profile_id: "fixture",
      });
      await expect(
        resolve("claude-opus-future", requestKind === "text" ? "image" : "text"),
      ).resolves.toMatchObject({ profile_id: "fixture" });
    },
  );

  it("a reserve breach never hides a row's own usage refusal: the pool stays undated and claims no quota", async () => {
    const context = pool([reserve(LATER), refusal]);
    await expect(resolveAccountForRun(context)).rejects.toMatchObject({
      code: "credential_pool_exhausted",
      resetsAt: null,
      problem: { context: { poolCauses: ["unavailable"], resetsAt: null } },
    });
    const exhausted = context.events.find((event) => event.type === "route.account.pool_exhausted");
    expect(exhausted?.payload["resets_at"]).toBeNull();
  });

  it.each([LATER, null])("a threshold alone keeps its reset (%s) and quota claim", async (at) => {
    await expect(resolveAccountForRun(pool([reserve(at)]))).rejects.toMatchObject({
      code: "credential_pool_exhausted",
      resetsAt: at,
      problem: { context: { poolCauses: ["quota"], resetsAt: at } },
    });
  });

  it.each([FUTURE, null])(
    "keeps the provider cooldown over a threshold reset (%s) at pool admission",
    async (at) => {
      const dated = quotaRead("codex_rollout", { id: "cooldown", cooldown_until: LATER });
      const context = pool([reserve(at), dated]);
      await expect(resolveAccountForRun(context)).rejects.toMatchObject({
        code: "credential_pool_exhausted",
        resetsAt: LATER,
        problem: { context: { poolCauses: ["quota"], resetsAt: LATER, quotaResetsAt: LATER } },
      });
      expect(context.events).toContainEqual({
        type: "route.account.pool_exhausted",
        payload: expect.objectContaining({ resets_at: LATER }),
      });
    },
  );
});

function autoAskWithSpentLogin(other: Partial<CredentialProfileStatus>) {
  const resetsAt = "2099-06-01T00:00:00.000Z";
  const snapshots: QuotaSnapshot[] = [
    {
      subject: {
        harness: "agy",
        credential_route: "vendor_native",
        plan_label: null,
        subject_id: "a",
      },
      source: "agy_command_usage",
      observed_at: new Date().toISOString(),
      freshness: "fresh",
      constraints: [
        {
          id: "daily",
          label: "Daily quota",
          used_ratio: 1,
          window_seconds: 86400,
          resets_at: resetsAt,
          cooldown_until: null,
        },
      ],
    },
  ];
  const noteRecentTimeoutSelection = vi.fn();
  const context = ctx({
    harnessId: "agy",
    registry: ["a", "b"].map((profile_id) => profileRow({ profile_id, harness_id: "agy" })),
    authPreference: "auto",
    noteRecentTimeoutSelection,
    snapshots,
    quota: { snapshots, absences: [] },
    probe: async (row) => ({
      profile_id: row.profile_id,
      harness_id: row.harness_id,
      availability: "available",
      verification: "passed",
      verification_source: "vendor",
      last_verified_at: null,
      ...(row.profile_id === "b" ? other : {}),
    }),
  });
  return { context, resetsAt, noteRecentTimeoutSelection };
}

it("AGY Auto Ask keeps the spent login's reset beside a vendor sign-out", async () => {
  const { context, resetsAt } = autoAskWithSpentLogin({
    availability: "unavailable",
    verification: "failed",
  });
  await expect(resolveAccountForRun(context)).rejects.toMatchObject({
    code: "credential_pool_exhausted",
    resetsAt,
    message: expect.stringContaining('"b" needs sign-in'),
    problem: {
      context: {
        resetsAt,
        poolCauses: ["quota", "auth"],
        signInAccounts: [{ credentialProfileId: "b", state: "required" }],
      },
    },
  });
  expect(context.events).toMatchObject([
    { type: "route.account.pool_exhausted", payload: { resets_at: resetsAt } },
  ]);
  expect(context.apiKeyRouteNoted()).toBe(false);
});

it("AGY Auto Ask keeps the location refusal alongside the spent login's reset (#793)", async () => {
  const { context, resetsAt } = autoAskWithSpentLogin({
    verification: "failed",
    verification_reason: "unsupported_location",
    detail: "Service unavailable in your location",
    last_verified_at: new Date().toISOString(),
  });
  const error = await resolveAccountForRun(context).catch((e: unknown) => e);
  expect(error).toMatchObject({
    code: "credential_pool_exhausted",
    resetsAt,
    message: expect.stringContaining("b: Service unavailable in your location"),
    problem: { context: { poolCauses: ["quota", "unavailable"] } },
  });
  expect(error).not.toHaveProperty("problem.context.signInAccounts");
});

it.each([
  ["after", 1],
  ["at the same time as", 0],
  ["before", -1],
] as const)(
  "AGY Auto Ask reports the right cause for a location refusal %s a failed verification",
  async (_, delta) => {
    const at = Date.now() - 1000;
    const detail = "Service unavailable in your location";
    const { context, resetsAt } = autoAskWithSpentLogin({
      verification: "failed",
      verification_reason: "unsupported_location",
      detail,
      last_verified_at: new Date(at + delta).toISOString(),
    });
    context.unusable = [
      {
        harness_id: "agy",
        profile_id: "b",
        model: null,
        source: "local_probe",
        code: "verification_failed",
        detail: null,
        observed_at: new Date(at).toISOString(),
        expires_at: new Date(at + 3_600_000).toISOString(),
      },
    ];
    const error = await resolveAccountForRun(context).catch((e: unknown) => e);
    expect(error).toMatchObject({
      code: "credential_pool_exhausted",
      resetsAt,
      problem: { context: { poolCauses: ["quota", "unavailable"] } },
    });
    const path = "problem.context.signInAccounts";
    if (delta > 0) {
      expect.soft(error).toHaveProperty("message", expect.stringContaining(detail));
      expect(error).not.toHaveProperty(path);
    } else {
      expect(error).toHaveProperty(path, [{ credentialProfileId: "b", state: "unknown" }]);
      expect(error).not.toHaveProperty("message", expect.stringContaining(detail));
    }
  },
);

it("AGY Auto Ask refuses an undated mixed pool: one quota reset, one unknown sign-in (#785)", async () => {
  const { context, noteRecentTimeoutSelection } = autoAskWithSpentLogin({
    availability: "unknown",
    verification: "not_run",
  });
  await expect(resolveAccountForRun(context)).rejects.toMatchObject({
    message: expect.stringContaining("sign-in readiness is unknown"),
    resetsAt: null,
    credentialReadiness: { state: "unknown", retryable: true },
  });
  expect(context.events).not.toContainEqual(
    expect.objectContaining({ type: "route.account.pool_selected" }),
  );
  expect(noteRecentTimeoutSelection).not.toHaveBeenCalled();
  expect(context.apiKeyRouteNoted()).toBe(false);
});

describe("resolveAccountForRun ladder predicate (Enabled-toggle bypass fix)", () => {
  it("fails loud on a pre-existing ambiguous profile set before any readiness probe", async () => {
    let probes = 0;
    const context = ctx({
      harnessId: "agy",
      registry: [
        profileRow({ profile_id: "a", harness_id: "agy" }),
        profileRow({ profile_id: "b", harness_id: "agy" }),
      ],
      profileCardinality: {
        harnessId: "agy",
        platform: "win32",
        policy: {
          identity_scope: "os_user",
          max_enabled_profiles: 1,
          cleanup_owner: "vendor",
        },
        enabledProfileCount: 2,
        ambiguous: true,
      },
      probe: async (profile) => {
        probes += 1;
        return {
          profile_id: profile.profile_id,
          harness_id: profile.harness_id,
          availability: "available",
          verification: "passed",
          verification_source: "vendor",
          detail: "must not run",
          last_verified_at: null,
        };
      },
    });
    await expect(resolveAccountForRun(context)).rejects.toMatchObject({
      status: 409,
      code: "credential_profile_ambiguous",
      requiredActions: ["disable_extra_profiles"],
    });
    expect(probes).toBe(0);
  });

  it.each(["auto", "subscription"] as const)(
    "refuses a disabled subscription pool under %s without paid fallback",
    async (authPreference) => {
      const context = ctx({ registry: [profileRow({ enabled: false })], authPreference });
      await expect(resolveAccountForRun(context)).rejects.toMatchObject({
        code: "credential_pool_exhausted",
        category: "harness_unavailable",
      });
      expect(context.apiKeyRouteNoted()).toBe(false);
      const exhausted = context.events.find(
        (event) => event.type === "route.account.pool_exhausted",
      );
      expect(exhausted?.payload["fallback"]).toBeNull();
    },
  );

  it.each([
    { name: "no registered rows", registry: [] },
    {
      name: "only an API key",
      registry: [
        CredentialProfile.parse(
          profileRow({
            profile_id: "paid",
            credential_kind: "api_key",
            secret_ref: "anthropic:paid",
            isolation_locator: null,
          }),
        ),
      ],
    },
  ])("keeps the legacy default subject with $name", async ({ registry }) => {
    const context = ctx({ registry });
    await expect(resolveAccountForRun(context)).resolves.toBeNull();
    // The ladder path: no pool event, no paid-route note — the default
    // subject serves (unmigrated store).
    expect(context.apiKeyRouteNoted()).toBe(false);
    expect(context.events.map((event) => event.type)).not.toContain("route.account.pool_exhausted");
  });
});

describe("explicit api_key preference (Q3=A paid election)", () => {
  it.each([
    {
      state: "healthy",
      registry: [profileRow({ profile_id: "a" }), profileRow({ profile_id: "b" })],
    },
    { state: "disabled", registry: [profileRow({ enabled: false })] },
  ])(
    "discloses explicit api_key instead of selecting a $state subscription pool",
    async ({ registry }) => {
      const context = ctx({ registry, authPreference: "api_key" });
      await expect(resolveAccountForRun(context)).resolves.toBeNull();
      expect(context.apiKeyRouteNoted()).toBe(true);
      expect(context.events.map((event) => event.type)).not.toContain(
        "route.account.pool_selected",
      );
      const disclosed = context.events.find(
        (event) => event.type === "route.account.pool_exhausted",
      );
      expect(disclosed?.payload["fallback"]).toBe("api_key_route");
    },
  );

  it("an explicit PIN outranks the api_key preference — the pin routes (strict pin doctrine)", async () => {
    const pinned = profileRow({ profile_id: "a" });
    const context = ctx({
      registry: [pinned, profileRow({ profile_id: "b" })],
      pinnedProfile: pinned,
      authPreference: "api_key",
    });
    await expect(resolveAccountForRun(context)).resolves.toBe(pinned);
    expect(context.apiKeyRouteNoted()).toBe(false);
    expect(context.events).toHaveLength(0);
  });

  it("keeps a bound config-dir route during the adapter's bounded stale grace", async () => {
    const bound = profileRow({ profile_id: "bound" });
    const context = ctx({
      registry: [bound, profileRow({ profile_id: "other" })],
      boundProfileId: "bound",
      probe: async (profile) => ({
        profile_id: profile.profile_id,
        harness_id: profile.harness_id,
        availability: "unknown" as const,
        verification: "not_run" as const,
        verification_source: "local_store" as const,
        stale: true,
        stale_age_ms: 42,
        detail: "auth-status probe is stale",
        last_verified_at: null,
      }),
    });
    await expect(resolveAccountForRun(context)).resolves.toBe(bound);
    expect(context.events).toHaveLength(0);
  });

  it("refuses a revoked pin before probing its local status", async () => {
    const pinned = profileRow({ profile_id: "pinned" });
    let probes = 0;
    const context = ctx({
      registry: [pinned],
      pinnedProfile: pinned,
      probe: async (profile) => {
        probes += 1;
        return {
          profile_id: profile.profile_id,
          harness_id: profile.harness_id,
          availability: "unknown" as const,
          verification: "not_run" as const,
          verification_source: "local_store" as const,
          stale: true,
          stale_age_ms: 42,
          detail: "auth-status probe is stale",
          last_verified_at: null,
        };
      },
      unusable: [
        {
          harness_id: "claude",
          profile_id: "pinned",
          model: null,
          code: "auth_revoked",
          source: "vendor_poller",
          detail: "vendor rejected this profile",
          observed_at: "2026-01-01T00:00:00.000Z",
          expires_at: "2099-01-01T00:00:00.000Z",
        },
      ],
    });
    await expect(resolveAccountForRun(context)).rejects.toMatchObject({
      message:
        'credential profile "pinned" (claude) credential is unusable (auth_revoked; a pinned account never rotates)',
    });
    expect(probes).toBe(0);
  });

  it("refuses exactly the pinned Claude row under verification_required (#703)", async () => {
    const pinned = profileRow({ profile_id: "pinned" });
    const other = profileRow({ profile_id: "other" });
    const probe = vi.fn(async () => {
      throw new Error("unexpected profile probe");
    });
    const refusal = classifyStatusError({
      type: "status",
      session_id: "fixture",
      ts: new Date().toISOString(),
      status: { kind: "api_retry", error_category: "verification_required" },
      payload: { entitlement_denied: true },
      text: "fixture vendor message",
    });
    const observation = credentialStreamRefusal({
      harnessId: pinned.harness_id,
      profileId: pinned.profile_id,
      model: "fixture-model",
      route: "vendor_native",
      refusal: refusal!,
    });
    const context = ctx({
      registry: [pinned, other],
      pinnedProfile: pinned,
      probe,
      unusable: [observation!],
    });
    await expect(resolveAccountForRun(context)).rejects.toMatchObject({
      name: "HarnessUnavailableError",
      message:
        'credential profile "pinned" (claude) credential is unusable ' +
        "(capability_refused; a pinned account never rotates): verification_required",
    });
    expect(context.events).toEqual([]);
    await expect(resolveAccountForRun({ ...context, pinnedProfile: other })).resolves.toBe(other);
    expect(probe).not.toHaveBeenCalled();
  });
});

describe("bound-row A7 unusable ledger (thread stickiness)", () => {
  it("excludes a model-incompatible binding before probing it again", async () => {
    const probes: string[] = [];
    const context = ctx({
      registry: [profileRow({ profile_id: "a" }), profileRow({ profile_id: "b" })],
      boundProfileId: "a",
      excludedProfileIds: new Set(["a"]),
      probe: async (profile) => {
        probes.push(profile.profile_id);
        return {
          profile_id: profile.profile_id,
          harness_id: profile.harness_id,
          availability: "available",
          verification: "passed",
          verification_source: "local_store",
          detail: "test profile ready",
          last_verified_at: null,
        };
      },
    });
    await expect(resolveAccountForRun(context)).resolves.toMatchObject({ profile_id: "b" });
    expect(probes).toEqual(["b"]);
    expect(
      context.events.find((event) => event.type === "route.account.lane_switch")?.payload,
    ).toMatchObject({
      from_profile_id: "a",
      to_profile_id: "b",
      reason: "this request already found the bound account unable to serve it",
    });
  });

  it("never turns an explicit pin into Auto through unpinned exclusions", async () => {
    const pinned = profileRow({ profile_id: "a" });
    const context = ctx({
      registry: [pinned, profileRow({ profile_id: "b" })],
      pinnedProfile: pinned,
      boundProfileId: "a",
      excludedProfileIds: new Set(["a"]),
    });
    await expect(resolveAccountForRun(context)).resolves.toBe(pinned);
    expect(context.events).toEqual([]);
  });

  it("a condemned bound row re-pools with the DISCLOSED lane switch — never re-discovered by spending an attempt", async () => {
    const context = ctx({
      registry: [profileRow({ profile_id: "a" }), profileRow({ profile_id: "b" })],
      boundProfileId: "a",
      unusable: [
        {
          harness_id: "claude",
          profile_id: "a",
          model: null,
          code: "auth_revoked",
          source: "vendor_poller",
          detail: "the vendor rejected this profile's credential",
          observed_at: "2026-01-01T00:00:00.000Z",
          expires_at: "2099-01-01T00:00:00.000Z",
        },
      ],
    });
    await expect(resolveAccountForRun(context)).resolves.toMatchObject({ profile_id: "b" });
    const laneSwitch = context.events.find((event) => event.type === "route.account.lane_switch");
    expect(laneSwitch?.payload).toMatchObject({ from_profile_id: "a", to_profile_id: "b" });
    expect(String(laneSwitch?.payload["reason"])).toMatch(/unusable \(auth_revoked\)/);
  });

  it("a rotation list names the pool's causes: an unbound row outside it states none, the bound row keeps its own", async () => {
    const revokedB = {
      harness_id: "claude",
      profile_id: "b",
      model: null,
      code: "auth_revoked" as const,
      source: "vendor_poller" as const,
      detail: "the vendor rejected this profile's credential",
      observed_at: "2026-01-01T00:00:00.000Z",
      expires_at: "2099-01-01T00:00:00.000Z",
    };
    const causes = async (boundProfileId: string | null) => {
      const context = ctx({
        registry: [profileRow({ profile_id: "a" }), profileRow({ profile_id: "b" })],
        policy: { limit_action: "fail", rotation_eligible: ["a"], headroom_threshold: 0.9 },
        boundProfileId,
        unusable: [revokedB],
        probe: async (profile) => ({
          profile_id: profile.profile_id,
          harness_id: profile.harness_id,
          availability: "unavailable",
          verification: "failed",
          verification_source: "local_store",
          detail: "local store unreadable",
          last_verified_at: null,
        }),
      });
      const error = await resolveAccountForRun(context).then(
        () => null,
        (err: { code?: string; problem?: { context?: { poolCauses?: string[] } } }) => err,
      );
      expect(error?.code).toBe("credential_pool_exhausted");
      return [...(error?.problem?.context?.poolCauses ?? [])].sort();
    };
    // b is never probed for the pool (outside the list): no cause of its refusal.
    expect(await causes(null)).toEqual(["unavailable"]);
    // The thread's own bound b re-pools; its revoked credential still states a cause.
    expect(await causes("b")).toEqual(["auth", "unavailable"]);
  });
});

describe("model-substitution observations (model operations only)", () => {
  const substitutions = [
    {
      harness_id: "claude",
      profile_id: "a",
      requested_model: "model-a",
      served_model: "model-b",
      observed_at: "2026-09-20T10:00:00.000Z",
      expires_at: "2099-01-01T00:00:00.000Z",
    },
  ];
  const registry = [profileRow({ profile_id: "a" }), profileRow({ profile_id: "b" })];

  it("moves the unbound pool choice to an unmarked sibling and changes nothing without them", async () => {
    const plain = ctx({ registry, model: "model-a" });
    await expect(resolveAccountForRun(plain)).resolves.toMatchObject({ profile_id: "a" });
    const marked = ctx({ registry, model: "model-a", substitutions });
    await expect(resolveAccountForRun(marked)).resolves.toMatchObject({ profile_id: "b" });
    const otherModel = ctx({ registry, model: "model-z", substitutions });
    await expect(resolveAccountForRun(otherModel)).resolves.toMatchObject({ profile_id: "a" });
  });

  it("still selects a marked account when it is the only one, or every account is marked", async () => {
    const solo = ctx({ registry: [registry[0]!], model: "model-a", substitutions });
    await expect(resolveAccountForRun(solo)).resolves.toMatchObject({ profile_id: "a" });
    const all = ctx({
      registry,
      model: "model-a",
      substitutions: [
        ...substitutions,
        { ...substitutions[0]!, profile_id: "b", observed_at: "2026-09-20T09:00:00.000Z" },
      ],
    });
    await expect(resolveAccountForRun(all)).resolves.toMatchObject({ profile_id: "b" });
    expect(all.events.map((event) => event.type)).toEqual(["route.account.pool_selected"]);
  });

  it("never moves an explicit pin or a usable bound account", async () => {
    const pinned = ctx({ registry, pinnedProfile: registry[0]!, model: "model-a", substitutions });
    await expect(resolveAccountForRun(pinned)).resolves.toBe(registry[0]);
    expect(pinned.events).toEqual([]);
    const bound = ctx({ registry, boundProfileId: "a", model: "model-a", substitutions });
    await expect(resolveAccountForRun(bound)).resolves.toBe(registry[0]);
    expect(bound.events).toEqual([]);
  });
});

describe("login proofs in rank order (raw-model selection, INV-135)", () => {
  const ids = Array.from({ length: 23 }, (_, i) => `login-${String(i + 1).padStart(2, "0")}`);
  const rows = ids.map((profile_id) => profileRow({ profile_id }));
  type Login = "ready" | "signed_out" | "stuck";
  const window = (id: string, used: number): QuotaSnapshot => ({
    subject: {
      harness: "claude",
      credential_route: "vendor_native",
      plan_label: null,
      subject_id: id,
    },
    source: "claude_oauth_usage",
    freshness: "fresh",
    observed_at: new Date().toISOString(),
    constraints: [
      {
        id: "five_hour",
        label: "5h",
        used_ratio: used,
        window_seconds: 18_000,
        resets_at: new Date(Date.now() + 3_600_000).toISOString(),
        cooldown_until: null,
      },
    ],
  });
  /** One decision; `used` null leaves a row's quota unknown. */
  async function decide(
    probeInRankOrder: boolean,
    logins: (id: string) => Login,
    used: (id: string) => number | null,
    overrides: Partial<AccountResolutionContext> = {},
  ) {
    const asked: string[] = [];
    let together = 0;
    let most = 0;
    const snapshots = ids.flatMap((id) => {
      const ratio = used(id);
      return ratio === null ? [] : [window(id, ratio)];
    });
    const context = ctx({
      registry: rows,
      snapshots,
      quota: { snapshots, absences: [] },
      model: "opus",
      nativeCredentialsDisabled: true,
      probeInRankOrder,
      ...overrides,
      probe: async ({ profile_id, harness_id }) => {
        asked.push(profile_id);
        most = Math.max(most, ++together);
        await Promise.resolve();
        together--;
        const login = logins(profile_id);
        return {
          profile_id,
          harness_id,
          availability:
            login === "ready" ? "available" : login === "stuck" ? "unknown" : "unavailable",
          verification: login === "ready" ? "passed" : login === "stuck" ? "not_run" : "failed",
          verification_source: "local_store",
          detail: login,
          last_verified_at: null,
        };
      },
    });
    const outcome = await resolveAccountForRun(context).then(
      (row) => ({ chose: row?.profile_id ?? null }),
      (error: Error & { code?: string; resetsAt?: string | null }) => ({
        refused: [error.code, error.message.replace(/\d{4}-[\dT:.-]+Z/g, "<time>")],
      }),
    );
    return { outcome, asked, most, events: context.events.map((event) => event.type) };
  }

  it("asks one login of 23, not every one, and chooses the same account", async () => {
    // login-07 has the most headroom left.
    const used = (id: string) => (id === "login-07" ? 0.1 : 0.5);
    const every = await decide(false, () => "ready", used);
    const ordered = await decide(true, () => "ready", used);
    expect([every.asked.length, ordered.asked.length]).toEqual([23, 1]);
    expect(ordered.asked).toEqual(["login-07"]);
    expect(ordered.outcome).toEqual({ chose: "login-07" });
    expect(ordered.outcome).toEqual(every.outcome);
    expect(ordered.events).toEqual(every.events);
  });

  it("passes over a login lost meanwhile, and never asks a spent one while another can serve", async () => {
    const used = (id: string) => (id === "login-01" ? 1 : id === "login-02" ? 0.1 : 0.5);
    const ordered = await decide(true, (id) => (id === "login-02" ? "signed_out" : "ready"), used);
    expect(ordered.outcome).toEqual({ chose: "login-03" });
    expect(ordered.asked).toEqual(["login-02", "login-03"]);
  });

  it("asks a bound login first and reuses its answer in the pool", async () => {
    const lost = (id: string) => (id === "login-05" ? "signed_out" : "ready");
    const kept = await decide(
      true,
      () => "ready",
      () => null,
      { boundProfileId: "login-05" },
    );
    expect(kept.asked).toEqual(["login-05"]);
    const moved = await decide(true, lost, () => null, { boundProfileId: "login-05" });
    expect(moved.outcome).toEqual({ chose: "login-01" });
    expect(moved.asked).toEqual(["login-05", "login-01"]);
    expect(moved.events).toContain("route.account.lane_switch");
  });

  it("asks each login once and gives the whole pool's refusal when none serves", async () => {
    for (const [logins, used] of [
      [() => "signed_out", () => null],
      [() => "ready", () => 1],
      // A signed-out row's reset never dates the pool.
      [(id: string) => (id > "login-10" ? "ready" : "signed_out"), () => 1],
    ] as Array<[(id: string) => Login, (id: string) => number | null]>) {
      const every = await decide(false, logins, used);
      const ordered = await decide(true, logins, used);
      expect(ordered.outcome).toHaveProperty("refused");
      expect(ordered.outcome).toEqual(every.outcome);
      expect([...ordered.asked].sort()).toEqual(ids);
    }
  });

  it("widens after a check that gives no verdict, so a stuck CLI costs few timeouts", async () => {
    const stuck = await decide(
      true,
      () => "stuck",
      () => null,
    );
    expect([...stuck.asked].sort()).toEqual(ids);
    // 1 + 2 + 4 + 8 + 8: five waits, not 23.
    expect(stuck.most).toBe(8);
    const one = await decide(
      true,
      (id) => (id === "login-01" ? "stuck" : "ready"),
      () => null,
    );
    expect(one.outcome).toEqual({ chose: "login-02" });
    expect(one.asked).toEqual(["login-01", "login-02", "login-03"]);
  });

  it("chooses what a proof of the whole pool chooses, over many mixed pools", async () => {
    let seed = 7;
    const random = () => (seed = (seed * 48_271) % 2_147_483_647) / 2_147_483_647;
    let fewer = 0;
    for (let round = 0; round < 60; round++) {
      const share = random();
      const logins = new Map<string, Login>(
        ids.map((id) => [id, random() < share ? "ready" : random() < 0.8 ? "signed_out" : "stuck"]),
      );
      const usage = new Map(
        ids.map((id) => [
          id,
          random() < 0.3 ? null : random() < 0.3 ? 1 : Math.round(random() * 8) / 10,
        ]),
      );
      const now = new Date().toISOString();
      const marked = {
        policy: {
          limit_action: "fail" as const,
          rotation_eligible: random() < 0.3 ? ids.filter(() => random() < 0.5) : [],
          headroom_threshold: 0.9,
        },
        excludedProfileIds: new Set(ids.filter(() => random() < 0.1)),
        refusals: ids
          .filter(() => random() < 0.2)
          .map((profile_id) => ({
            harness_id: "claude",
            profile_id,
            requested_model: "opus",
            observed_at: now,
            expires_at: new Date(Date.now() + 60_000).toISOString(),
          })),
        lastService: {
          orders: () =>
            new Map([
              ["login-09", 3],
              ["login-04", 2],
            ]),
        },
      };
      const login = (id: string) => logins.get(id)!;
      const used = (id: string) => usage.get(id) ?? null;
      const every = await decide(false, login, used, marked);
      const ordered = await decide(true, login, used, marked);
      expect(ordered.outcome).toEqual(every.outcome);
      expect(new Set(ordered.asked).size).toBe(ordered.asked.length);
      expect(ordered.asked.length).toBeLessThanOrEqual(every.asked.length);
      if (ordered.asked.length < every.asked.length) fewer++;
    }
    expect(fewer).toBeGreaterThan(30);
  });
});

describe("account order weekly_reset_first in the resolver (INV-135)", () => {
  const DAY = 86_400_000;
  const registry = ["a", "b", "c"].map((profile_id) => profileRow({ profile_id }));
  /** One fresh read: how much of the week is used, and in how many days it ends. */
  const week = (id: string, used_ratio: number, days: number | null): QuotaSnapshot => ({
    subject: {
      harness: "claude",
      credential_route: "vendor_native",
      plan_label: null,
      subject_id: id,
    },
    source: "claude_oauth_usage",
    freshness: "fresh",
    observed_at: new Date().toISOString(),
    constraints: [
      {
        id: "seven_day",
        label: "7 day",
        used_ratio,
        window_seconds: 604_800,
        resets_at: days === null ? null : new Date(Date.now() + days * DAY).toISOString(),
        cooldown_until: null,
      },
    ],
  });
  const weeks = [week("a", 0.1, 6), week("b", 0.5, 4), week("c", 0.8, 1)];
  const choose = async (
    order: { order?: "weekly_reset_first" },
    snapshots: QuotaSnapshot[] = weeks,
    over: Partial<AccountResolutionContext> = {},
  ) => {
    const asked: string[] = [];
    const answer = ctx().probe!;
    const context = ctx({
      registry,
      snapshots,
      quota: { snapshots, absences: [] },
      policy: { limit_action: "auto", rotation_eligible: [], headroom_threshold: 1, ...order },
      probeInRankOrder: true,
      probe: (profile) => {
        asked.push(profile.profile_id);
        return answer(profile);
      },
      ...over,
    });
    const chosen = await resolveAccountForRun(context);
    return { chosen: chosen?.profile_id, asked, events: context.events };
  };
  const weekly = { order: "weekly_reset_first" } as const;

  it("checks and takes the login whose week ends first, and the event names the date", async () => {
    const byDefault = await choose({});
    expect(byDefault).toMatchObject({ chosen: "a", asked: ["a"] });
    expect(byDefault.events[0]!.payload).not.toHaveProperty("weekly_resets_at");
    const opted = await choose(weekly);
    expect(opted).toMatchObject({ chosen: "c", asked: ["c"] });
    expect(opted.events).toEqual([
      {
        type: "route.account.pool_selected",
        payload: {
          ...byDefault.events[0]!.payload,
          profile_id: "c",
          headroom: expect.closeTo(0.2),
          weekly_resets_at: weeks[2]!.constraints[0]!.resets_at,
        },
      },
    ]);
    const undated = await choose(weekly, [week("a", 0.1, null)]);
    expect(undated.events[0]!.payload).toMatchObject({ profile_id: "a", weekly_resets_at: null });
  });

  it("leaves a pin and a healthy bound account alone, and moves a spent one to the soonest week", async () => {
    expect(await choose(weekly, weeks, { pinnedProfile: registry[0]! })).toMatchObject({
      chosen: "a",
      events: [],
    });
    expect(await choose(weekly, weeks, { boundProfileId: "a" })).toMatchObject({
      chosen: "a",
      asked: ["a"],
      events: [],
    });
    const spent = [week("a", 1, 6), weeks[1]!, weeks[2]!];
    expect((await choose({}, spent, { boundProfileId: "a" })).chosen).toBe("b");
    expect((await choose(weekly, spent, { boundProfileId: "a" })).chosen).toBe("c");
  });
});
