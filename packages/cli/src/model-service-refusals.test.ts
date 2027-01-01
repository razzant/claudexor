import { describe, expect, expectTypeOf, it, vi } from "vitest";
import {
  ControlProblem,
  CredentialProfile,
  GlobalConfig,
  type CredentialProfileStatus,
  type QuotaSnapshot,
} from "@claudexor/schema";
import {
  resolveAccountForRun,
  type AccountResolutionContext,
  type SignInAccount,
} from "@claudexor/orchestrator";
import { poolExhausted, refusalProblem } from "./model-service-refusals.js";
import { createAccountEvidence, QuotaRegistry } from "@claudexor/daemon";
import { createModelAccountAdmission } from "./model-account-admission.js";
import { ModelLoginReadiness } from "./model-login-readiness.js";
import { memoryEventLedger } from "./test-support/memory-event-ledger.js";

const reset = "2099-01-02T00:00:00.000Z";
const spent = (id: string, resets_at: string | null = reset, used_ratio = 1): QuotaSnapshot => ({
  subject: {
    harness: "claude",
    credential_route: "vendor_native",
    subject_id: id,
    plan_label: null,
  },
  source: "claude_oauth_usage",
  freshness: "fresh",
  observed_at: new Date().toISOString(),
  constraints: [
    {
      id: "week",
      label: "Week",
      window_seconds: 604800,
      used_ratio,
      resets_at,
      cooldown_until: null,
    },
  ],
});
const required = (credentialProfileId: string) =>
  ({ credentialProfileId, state: "required" }) as const;
const unknown = (credentialProfileId: string) =>
  ({ credentialProfileId, state: "unknown" }) as const;

function pool(
  ids: string[],
  snapshots: QuotaSnapshot[] = [],
  options: Partial<AccountResolutionContext> = {},
): AccountResolutionContext {
  return {
    harnessId: "claude",
    registry: ids.map((profile_id) =>
      CredentialProfile.parse({
        harness_id: "claude",
        profile_id,
        display_name: profile_id,
        credential_kind: "config_dir_login",
        isolation_locator: `/fixture/${profile_id}`,
      }),
    ),
    policy: { limit_action: "auto", rotation_eligible: [], headroom_threshold: 1 },
    snapshots,
    quota: { snapshots, absences: [] },
    unusable: [],
    probeInRankOrder: true,
    probe: async ({ profile_id, harness_id }): Promise<CredentialProfileStatus> => ({
      profile_id,
      harness_id,
      verification_source: "local_store",
      last_verified_at: null,
      ...(profile_id.startsWith("out")
        ? { availability: "unavailable", verification: "not_run" }
        : profile_id.startsWith("busy")
          ? { availability: "unknown", verification: "not_run" }
          : { availability: "available", verification: "passed" }),
    }),
    pinnedProfile: null,
    boundProfileId: null,
    threadId: null,
    model: "opus",
    defaultRoute: null,
    nativeCredentialsDisabled: true,
    authPreference: "subscription",
    notePoolApiKeyRoute() {},
    emit() {},
    ...options,
  };
}

async function refused(ctx: AccountResolutionContext, catalog = new Map<string, ControlProblem>()) {
  const error = await resolveAccountForRun(ctx).catch((e: unknown) => e);
  expect(error).toMatchObject({ code: "credential_pool_exhausted" });
  const problem = refusalProblem(poolExhausted("claude", error, catalog));
  expect(problem.context).not.toHaveProperty("poolCauses");
  return problem;
}

describe("model pool sign-in evidence", () => {
  it("keeps a late 100% weekly reserve out of the quota fold after catalog exclusion", async () => {
    const ctx = pool(["a", "b"]);
    const profiles = [...ctx.registry];
    const cfg = GlobalConfig.parse({
      credential_profiles: profiles,
      harnesses: { claude: { profile_policy: ctx.policy } },
    });
    const accounts = createAccountEvidence();
    const readiness = new ModelLoginReadiness(accounts.credentials);
    const quota = new QuotaRegistry(memoryEventLedger(new Date().toISOString()));
    quota.upsert(spent("b"));
    try {
      const raw = createModelAccountAdmission({
        deps: { ...accounts, quota: () => quota },
        config: () => cfg,
        readiness,
        registry: new Map(),
        capabilities: accounts.capabilities,
      });
      const input: Parameters<typeof raw.pickAccount>[0] = {
        account: { mode: "auto" },
        requestKind: "text",
        model: "opus",
        admitted: {
          sourceId: "claude",
          harnessId: "claude",
          profiles,
          policy: cfg.harnesses.claude!.profile_policy,
          bound: null,
          pinnedProfile: null,
          probe: ctx.probe,
          signal: new AbortController().signal,
          creditPool: new Set(),
        },
        excluded: new Set(),
        catalogRefusals: new Map(),
      };
      expect((await raw.pickAccount(input)).profile.profile_id).toBe("a");
      input.excluded.add("a");
      input.catalogRefusals.set(
        "a",
        ControlProblem.parse({ code: "model_unavailable", message: "absent", retryable: false }),
      );
      cfg.harnesses.claude!.profile_policy = {
        ...input.admitted.policy,
        accounts: { a: { weekly_keep_percent: 100 } },
      };
      await expect(raw.pickAccount(input)).rejects.toMatchObject({
        problem: {
          code: "subscription_window_exhausted",
          context: {
            poolCause: "quota",
            resetsAt: reset,
            heldAccounts: [{ credentialProfileId: "a", reason: expect.stringContaining("100%") }],
          },
        },
      });
    } finally {
      readiness.close();
      accounts.retire();
    }
  });

  it("keeps the all-quota verdict", async () => {
    const problem = await refused(pool(["a", "b"], [spent("a"), spent("b")]));
    expect(problem.code).toBe("subscription_window_exhausted");
    expect(problem.context).toEqual({ source: "claude", poolCause: "quota", resetsAt: reset });
  });

  it.each([false, true])(
    "keeps the reset beside a signed-out login (weekly reserve %s)",
    async (reserve) => {
      const ctx = pool(["a", "out"], [spent("a", reset, reserve ? 0.85 : 1), spent("out", null)]);
      if (reserve) ctx.policy.accounts = { a: { weekly_keep_percent: 20 } };
      const problem = await refused(ctx);
      expect(problem).toMatchObject({
        code: "credential_pool_exhausted",
        message: expect.stringContaining('"out" needs sign-in'),
        context: { poolCause: "mixed", resetsAt: reset, signInAccounts: [required("out")] },
      });
      expect(problem.context).not.toHaveProperty("quotaResetsAt");
      if (reserve)
        expect(problem.context.heldAccounts).toMatchObject([{ credentialProfileId: "a" }]);
    },
  );

  it.each([reset, null])("separates quota (%s) from an unanswered login check", async (at) => {
    const ctx = pool(["a", "busy"], [spent("a", at), spent("busy", null)]);
    const error = await resolveAccountForRun(ctx).catch((e: unknown) => e);
    expect(error).toMatchObject({ resetsAt: at });
    const problem = refusalProblem(poolExhausted("claude", error, new Map()));
    expect(problem.code).toBe("credential_pool_exhausted");
    expect(problem.message).toContain('sign-in for "busy" could not be checked');
    expect(problem.context).toEqual({
      source: "claude",
      poolCause: "unavailable",
      resetsAt: null,
      quotaResetsAt: at,
      signInAccounts: [unknown("busy")],
    });
  });

  it("orders logins by remedy and id across the resolver and the catalog", async () => {
    expectTypeOf<SignInAccount>().toEqualTypeOf<{
      credentialProfileId: string;
      state: "required" | "unknown";
    }>();
    const ids = ["out2", "busy2", "a", "out1", "busy1", "x", "y"];
    const catalog = ["z", "b"].map(
      (id) =>
        [
          id,
          ControlProblem.parse({ code: "auth_required", message: "revoked", retryable: false }),
        ] as const,
    );
    const verdict = async (reverse: boolean) => {
      const ctx = pool(reverse ? ids.toReversed() : ids, [spent("a")]);
      ctx.policy.accounts = { x: { role: "manual" }, y: { role: "manual" } };
      return refused(ctx, new Map(reverse ? catalog.toReversed() : catalog));
    };
    const problem = await verdict(false);
    expect(problem).toEqual(await verdict(true));
    expect(problem).toMatchObject({
      code: "credential_pool_exhausted",
      context: {
        poolCause: "unavailable",
        resetsAt: null,
        quotaResetsAt: reset,
        signInAccounts: [
          required("b"),
          required("out1"),
          required("out2"),
          required("z"),
          unknown("busy1"),
          unknown("busy2"),
        ],
      },
    });
    expect(problem.message).toContain('"b" needs sign-in');
  });

  it("names every missing login even outside the rotation list when preferred", async () => {
    const ctx = pool(["out2", "out1"], [], { boundProfileId: "out2" });
    ctx.policy.rotation_eligible = ["out1"];
    ctx.probe = vi.fn(ctx.probe!);
    const problem = await refused(ctx);
    expect(problem.code).toBe("auth_required");
    expect(problem.context).toEqual({
      source: "claude",
      poolCause: "auth",
      resetsAt: null,
      signInAccounts: [required("out1"), required("out2")],
    });
    expect(ctx.probe).toHaveBeenCalledTimes(2);
  });

  it("names a manual hold alongside the remaining sign-in remedy", async () => {
    const ctx = pool(["out", "manual"]);
    ctx.policy.accounts = { manual: { role: "manual" } };
    expect(await refused(ctx)).toMatchObject({
      code: "auth_required",
      context: {
        poolCause: "auth",
        resetsAt: null,
        signInAccounts: [required("out")],
        heldAccounts: [{ credentialProfileId: "manual" }],
      },
    });
  });

  it("keeps a catalog reset when the remaining login is unknown", async () => {
    const problem = await refused(
      pool(["busy"]),
      new Map([
        [
          "a",
          ControlProblem.parse({
            code: "subscription_window_exhausted",
            message: "limit",
            retryable: false,
            context: { resetsAt: reset },
          }),
        ],
      ]),
    );
    expect(problem.context).toMatchObject({
      poolCause: "unavailable",
      resetsAt: null,
      quotaResetsAt: reset,
      signInAccounts: [unknown("busy")],
    });
  });

  it("names a failed catalog sign-in check without inferring a quota", async () => {
    const catalog = new Map([
      [
        "b",
        ControlProblem.parse({
          code: "credential_probe_failed",
          message: "no answer",
          retryable: true,
        }),
      ],
    ]);
    const problem = await refused(pool(["out"]), catalog);
    expect(problem.context).toEqual({
      source: "claude",
      poolCause: "unavailable",
      resetsAt: null,
      signInAccounts: [required("out"), unknown("b")],
    });
  });

  it("keeps the proven quota date separate from an unread week and an unanswered login", async () => {
    const ctx = pool(["a", "reserve", "busy"], [spent("a")]);
    ctx.policy.accounts = { reserve: { weekly_keep_percent: 20 } };
    const error = await resolveAccountForRun(ctx).catch((e: unknown) => e);
    expect(error).toMatchObject({ code: "credential_pool_exhausted", resetsAt: null });
    const problem = refusalProblem(poolExhausted("claude", error, new Map()));
    expect(problem.context).toMatchObject({
      poolCause: "unavailable",
      resetsAt: null,
      quotaResetsAt: reset,
      heldAccounts: [{ credentialProfileId: "reserve" }],
      signInAccounts: [unknown("busy")],
    });
    expect(problem.message).toContain(`recheck ${reset}`);
  });

  it.each([
    ["spent only", [], []],
    ["signed out", ["out"], [required("out")]],
    ["unanswered", ["busy"], [unknown("busy")]],
  ] as const)(
    "keeps the quota date when a catalog recheck finds an unread protected week (%s)",
    async (_, siblings, signIns) => {
      const late = pool(["reserve"]);
      late.pinnedProfile = late.registry[0]!;
      late.policy.accounts = { reserve: { weekly_keep_percent: 20 } };
      const hold = await resolveAccountForRun(late).catch((e: Error) => refusalProblem(e));
      expect(hold).toMatchObject({ context: { refusal_basis: "owner_reserve", resetsAt: null } });
      const problem = await refused(
        pool(["a", ...siblings], [spent("a")]),
        new Map([["reserve", ControlProblem.parse(hold)]]),
      );
      expect(problem).toMatchObject({
        code: "credential_pool_exhausted",
        context: { poolCause: "unavailable", resetsAt: null, quotaResetsAt: reset },
      });
      expect(problem.context.signInAccounts ?? []).toEqual(signIns);
    },
  );

  it("withholds the quota date if another proven quota is undated", async () => {
    const ctx = pool(["a", "b", "busy"], [spent("a"), spent("b", null)]);
    expect((await refused(ctx)).context).toMatchObject({
      poolCause: "unavailable",
      resetsAt: null,
      quotaResetsAt: null,
    });
  });
});
