import { describe, expect, it, vi } from "vitest";
import {
  processingCostEvidence,
  prepareReviewerProcessing,
  prepareRoutedProcessing,
  quotaAdmissionModel,
  quotaJudgedModel,
} from "./processing-routing.js";
import { BudgetLedger, rankHarnesses } from "@claudexor/budget";
import {
  ModelFamilyUnresolvedError,
  prepareHarnessProcessing,
  selectModelFamilyVariant,
  type HarnessProcessingSpec,
  type PreparedHarnessProcessing,
} from "@claudexor/core";
import { GlobalConfig, type QuotaSnapshot } from "@claudexor/schema";
import { familyMemberBlock } from "./family-account-admission.js";
import type { RoutedAdapter, RunInput } from "./orchestrator.js";
import type { ReviewerSpec } from "@claudexor/review";

const prepared = (
  mode: "standard" | "fast",
  kind: "included" | "paid_credits" | "unknown",
): PreparedHarnessProcessing => ({
  model: "exact-model",
  receipt: {
    requested: mode,
    submitted: mode,
    submittedNative: mode,
    observed: "unknown",
    observedNative: [],
    reason: null,
    source: "fixture",
  },
  costBasis: { nativeMode: mode, kind, source: "fixture" },
});
describe("processing cost before ranking and reserve", () => {
  it("keeps omitted native processing on the ordinary billing path", () => {
    const legacy: PreparedHarnessProcessing = {
      model: "exact-model",
      receipt: {
        requested: null,
        submitted: null,
        submittedNative: null,
        observed: "unknown",
        observedNative: [],
        reason: "native_default_unconfirmed",
        source: "fixture",
      },
      costBasis: { nativeMode: null, kind: "unknown", source: "fixture" },
    };
    expect(processingCostEvidence(legacy, "subscription_entitlement", ["legacy"])).toBeUndefined();
  });
  it("keeps an explicit but unclassified native tier unknown", () => {
    const explicit: PreparedHarnessProcessing = {
      model: "exact-model",
      receipt: {
        requested: null,
        submitted: null,
        submittedNative: "scale",
        observed: "unknown",
        observedNative: [],
        reason: "native_explicit",
        source: "fixture",
      },
      costBasis: { nativeMode: "scale", kind: "unknown", source: "fixture" },
    };
    expect(
      processingCostEvidence(explicit, "subscription_entitlement", ["explicit"]),
    ).toMatchObject({
      billing: "unknown",
    });
  });

  it("premium mode outranks auth-only free inference without inventing an estimate", () => {
    const cost = processingCostEvidence(
      prepared("fast", "paid_credits"),
      "subscription_entitlement",
      ["fixture"],
    )!;
    expect(cost).toMatchObject({ billing: "metered", knowledge: "unknown", estimatedUsd: null });
    const ledger = new BudgetLedger({ kind: "finite", maxUsd: 0 });
    const candidates = [
      {
        harnessId: "premium",
        available: true,
        authRoute: { route: "vendor_native" as const, verification: "passed" as const },
        costEvidence: cost,
      },
      {
        harnessId: "ordinary",
        available: true,
        authRoute: { route: "vendor_native" as const, verification: "passed" as const },
      },
    ];
    expect(
      rankHarnesses(candidates, {
        goal: "economy",
        paidFallback: "never",
        intent: "implement",
        qualityTiers: {},
        ledger,
      }).map((c) => c.harnessId),
    ).toEqual(["ordinary"]);
    expect(
      ledger.reserve({ taskId: "t", intent: "implement", harnessId: "premium", cost }).denied,
    ).toBe("finite_zero");
    const finite = new BudgetLedger({ kind: "finite", maxUsd: 2 });
    expect(
      finite.reserve({ taskId: "t", intent: "implement", harnessId: "premium", cost }).granted,
    ).toBe(true);
  });
  it("retains verified ordinary included proof only when native Standard was submitted", () => {
    expect(
      processingCostEvidence(prepared("standard", "unknown"), "subscription_entitlement", [
        "verified",
      ])?.billing,
    ).toBe("subscription_entitlement");
    expect(
      processingCostEvidence(prepared("fast", "unknown"), "subscription_entitlement", ["verified"])
        ?.billing,
    ).toBe("unknown");
    expect(
      processingCostEvidence(prepared("standard", "unknown"), "unknown", ["unverified"])?.billing,
    ).toBe("unknown");
  });
  it.each([
    { kind: "finite" as const, maxUsd: 0 },
    { kind: "finite" as const, maxUsd: 2 },
  ])(
    "passes existing paid policy to native preparation before reviewer reservations: %j",
    async (budget) => {
      const prepareProcessing = vi.fn(async (spec: { allowPaid?: boolean }) =>
        prepared(
          spec.allowPaid ? "fast" : "standard",
          spec.allowPaid ? "paid_credits" : "included",
        ),
      );
      const reviewer = {
        adapter: { id: "fixture", prepareProcessing },
        providerFamily: "anthropic",
      } as unknown as ReviewerSpec;
      const input = { processingPreference: "fast", repoRoot: "/fixture" } as RunInput;
      const result = await prepareReviewerProcessing(
        [reviewer],
        input,
        GlobalConfig.parse({ routing: { paid_fallback: "allowed_within_cap" } }),
        budget,
      );
      expect(prepareProcessing).toHaveBeenCalledWith(
        expect.objectContaining({ allowPaid: budget.maxUsd > 0 }),
      );
      expect(result[0]?.processing?.receipt.submitted).toBe(
        budget.maxUsd > 0 ? "fast" : "standard",
      );
    },
  );
});

describe("routing-time preparation leaves an unresolved family selector to the spawn gate", () => {
  const unresolved = () =>
    vi.fn(async () => {
      throw new ModelFamilyUnresolvedError('model family selector "family/x" was refused');
    });
  const config = GlobalConfig.parse({});
  const budget = { kind: "finite" as const, maxUsd: 1 };

  it("a run route keeps no routing-time receipt instead of failing the run start", async () => {
    const route = {
      adapter: { id: "agy", prepareProcessing: unresolved() },
      quotaAdmission: { model: "family/x", profile: null },
      settings: null,
    } as unknown as RoutedAdapter;
    const input = { repoRoot: "/fixture", effort: "high" } as unknown as RunInput;
    await prepareRoutedProcessing([route], input, "/fixture", config, budget, undefined, "allowed");
    expect(route.processing).toBeUndefined();
    expect(route.processingIntent).toBeUndefined();
  });

  it("a deferred reviewer keeps the preference and paid policy its dispatch prepares under", async () => {
    const reviewer = {
      adapter: { id: "cursor", prepareProcessing: unresolved() },
      providerFamily: "cursor",
      requestedModel: "family/x",
    } as unknown as ReviewerSpec;
    const input = { repoRoot: "/fixture", processingPreference: "fast" } as RunInput;
    expect(await prepareReviewerProcessing([reviewer], input, config, budget)).toEqual([
      { ...reviewer, processingPreference: "fast", processingAllowPaid: true },
    ]);
  });

  /** A Cursor-shaped carrier: a family member, then its listed `-fast` pair only
   * when paid work is allowed and Fast was asked for (harness-cursor's rule). */
  const recovering = () => {
    const reads: string[][] = [[], ["grok-4.7-high", "grok-4.7-high-fast", "grok-4.7-low"]];
    let read = 0;
    const prepareProcessing = vi.fn(async (spec: HarnessProcessingSpec) => {
      const ids = reads[Math.min(read++, reads.length - 1)]!;
      const rows = ids.map((id) => ({
        id,
        label: null,
        context_window: null,
        routes: null,
        origin: "live" as const,
      }));
      const member = selectModelFamilyVariant(spec.effort, spec.model!, rows, "empty list").model!;
      const fast =
        spec.allowPaid !== false && spec.preference === "fast" && ids.includes(`${member}-fast`);
      const submittedNative = fast ? `${member}-fast` : member;
      return {
        model: submittedNative,
        receipt: {
          requested: spec.preference ?? null,
          submitted: fast ? ("fast" as const) : ("standard" as const),
          submittedNative,
          observed: "unknown" as const,
          observedNative: [],
          reason: null,
          source: "fixture",
        },
        costBasis: { nativeMode: submittedNative, kind: "unknown" as const, source: "fixture" },
      };
    });
    return prepareProcessing;
  };
  /** The dispatch preparation, field for field as review's prepareReviewerRunSpec builds it. */
  const dispatch = (reviewer: ReviewerSpec) =>
    prepareHarnessProcessing(reviewer.adapter, {
      preference: reviewer.processingPreference,
      model: reviewer.requestedModel ?? null,
      effort: reviewer.requestedEffort ?? null,
      cwd: "/fixture",
      credentialProfile: null,
      allowPaid: reviewer.processingAllowPaid,
    });

  it.each([
    ["paid_fallback never keeps Standard", "never", "grok-4.7-high"],
    ["an explicit Fast stays Fast", "allowed", "grok-4.7-high-fast"],
  ] as const)(
    "empty catalog at routing, recovered at dispatch: %s",
    async (_name, paidFallback, sent) => {
      const prepareProcessing = recovering();
      const reviewer = {
        adapter: { id: "cursor", prepareProcessing },
        providerFamily: "cursor",
        requestedModel: "family/grok-4.7",
        requestedEffort: "high",
      } as unknown as ReviewerSpec;
      const input = { repoRoot: "/fixture", processingPreference: "fast" } as RunInput;
      const routingConfig = GlobalConfig.parse(
        paidFallback === "never" ? { routing: { paid_fallback: "never" } } : {},
      );
      const [deferred] = await prepareReviewerProcessing([reviewer], input, routingConfig, budget);
      // Empty first read: no routing-time receipt, the policy is still carried.
      expect(deferred?.processing).toBeUndefined();
      expect(deferred?.processingPreference).toBe("fast");
      expect(deferred?.processingAllowPaid).toBe(paidFallback !== "never");
      const final = await dispatch(deferred!);
      expect(prepareProcessing).toHaveBeenCalledTimes(2);
      expect(final.receipt.submittedNative).toBe(sent);
    },
  );

  it("every other preparation failure still propagates", async () => {
    const reviewer = {
      adapter: {
        id: "cursor",
        prepareProcessing: vi.fn(async () => {
          throw new Error("catalog crashed");
        }),
      },
      providerFamily: "cursor",
    } as unknown as ReviewerSpec;
    await expect(
      prepareReviewerProcessing([reviewer], { repoRoot: "/fixture" } as RunInput, config, budget),
    ).rejects.toThrow("catalog crashed");
  });
});

describe("the model quota windows judge a request by", () => {
  it("is the prepared member of a family selector, else the request as given", () => {
    expect(quotaJudgedModel("family/grok-4.7", "grok-4.7-high")).toBe("grok-4.7-high");
    // Unprepared (or a receipt that is itself a selector): the selector stays.
    expect(quotaJudgedModel("family/grok-4.7", null)).toBe("family/grok-4.7");
    expect(quotaJudgedModel("family/grok-4.7", "family/grok-4.7")).toBe("family/grok-4.7");
    // A native id is judged as requested, even when a fast variant was submitted.
    expect(quotaJudgedModel("grok-4.7-high", "grok-4.7-high-fast")).toBe("grok-4.7-high");
    expect(quotaJudgedModel(undefined, "m1")).toBe(undefined);
    const route = (model: string | null, submittedNative: string | null) =>
      ({
        quotaAdmission: { model },
        processing: submittedNative ? { receipt: { submittedNative } } : undefined,
      }) as unknown as Parameters<typeof quotaAdmissionModel>[0];
    expect(quotaAdmissionModel(route("family/grok-4.7", "grok-4.7-low"))).toBe("grok-4.7-low");
    expect(quotaAdmissionModel(route("m1", "m1-fast"))).toBe("m1");
    expect(quotaAdmissionModel(route(null, null))).toBe(null);
  });
});

describe("a family lane moved to another account carries that account's whole subject", () => {
  const config = GlobalConfig.parse({});
  const budget = { kind: "finite" as const, maxUsd: 1 };
  const profile = (id: string) =>
    ({ profile_id: id, credential_kind: "config_dir_login" }) as never;
  /** Account a's admission: a dated login with its one-attempt Ask readiness. */
  const lane = () => {
    const readinessA = vi.fn(async () => undefined);
    const billingA = vi.fn(async () => "passed" as const);
    const route = {
      adapter: {
        id: "cursor",
        prepareProcessing: vi.fn(async (spec: HarnessProcessingSpec) => ({
          model: `member-on-${spec.credentialProfile?.profile_id}`,
          receipt: {
            requested: null,
            submitted: null,
            submittedNative: `member-on-${spec.credentialProfile?.profile_id}`,
            observed: "unknown" as const,
            observedNative: [],
            reason: null,
            source: "fixture",
          },
          costBasis: { nativeMode: null, kind: "unknown" as const, source: "fixture" },
        })),
      },
      quotaAdmission: {
        model: "family/x",
        profile: profile("a"),
        route: "vendor_native",
        recentTimeout: true,
      },
      paidFallback: "allowed",
      billingVerificationForProfile: billingA,
      assertCurrentAskReadiness: readinessA,
      authRouteEstimate: "local_session",
      settings: null,
    } as unknown as RoutedAdapter;
    return { route, readinessA, billingA };
  };
  const spent = (ids: string[]) => (p: { profile_id: string } | null) =>
    p && ids.includes(p.profile_id)
      ? Object.assign(new Error(`spent on ${p.profile_id}`), { quotaRefusal: {}, resetsAt: null })
      : null;
  const accounts = (spentIds: string[]) => {
    const billingB = vi.fn(async () => "passed" as const);
    return {
      billingB,
      seam: {
        memberBlock: () => spent(spentIds),
        reselect: vi.fn(
          async (_h: string, _m: string | null, _r: unknown, excluded: ReadonlySet<string>) =>
            excluded.has("b") ? null : profile("b"),
        ),
        // b's own admission: no dated login, so no readiness callback.
        subject: vi.fn(async (route: RoutedAdapter, next: never) => ({
          quotaAdmission: { ...route.quotaAdmission, profile: next, recentTimeout: undefined },
          paidFallback: "allowed" as const,
          billingVerificationForProfile: billingB,
          assertCurrentAskReadiness: undefined,
        })),
      } as never,
    };
  };
  const input = { repoRoot: "/fixture", effort: "high" } as unknown as RunInput;

  it("a's spent member moves the lane to b: b's billing and no stale a readiness", async () => {
    const { route, readinessA } = lane();
    const { seam, billingB } = accounts(["a"]);
    const refused = await prepareRoutedProcessing(
      [route],
      input,
      "/f",
      config,
      budget,
      undefined,
      "allowed",
      seam,
    );
    expect(refused).toEqual([]);
    expect(route.quotaAdmission.profile?.profile_id).toBe("b");
    expect(route.processing?.receipt.submittedNative).toBe("member-on-b");
    expect(route.assertCurrentAskReadiness).toBeUndefined();
    expect(route.billingVerificationForProfile).toBe(billingB);
    expect(readinessA).not.toHaveBeenCalled();
  });

  it("no account serves: a's whole subject is restored and the refusal is returned", async () => {
    const { route, readinessA, billingA } = lane();
    const { seam } = accounts(["a", "b"]);
    const refused = await prepareRoutedProcessing(
      [route],
      input,
      "/f",
      config,
      budget,
      undefined,
      "allowed",
      seam,
    );
    expect(refused).toHaveLength(1);
    expect((refused[0]!.error as { code?: string }).code).toBe("credential_pool_exhausted");
    expect(route.quotaAdmission.profile?.profile_id).toBe("a");
    expect(route.assertCurrentAskReadiness).toBe(readinessA);
    expect(route.billingVerificationForProfile).toBe(billingA);
    expect(route.processing).toBeUndefined();
  });
});

describe("a profile-less family member is judged on the route its explicit preference names (#121)", () => {
  const budget = { kind: "finite" as const, maxUsd: 1 };
  type Mode = "local_session" | "api_key";
  const both: Mode[] = ["local_session", "api_key"];
  const cooled = (route: "vendor_native" | "managed_api_key"): QuotaSnapshot => ({
    subject: { harness: "agy", credential_route: route, plan_label: null, subject_id: null },
    source: "codex_app_server",
    observed_at: new Date().toISOString(),
    freshness: "fresh",
    constraints: [
      {
        id: "cooldown",
        label: "Cooldown",
        used_ratio: null,
        window_seconds: null,
        resets_at: null,
        cooldown_until: new Date(Date.now() + 60_000).toISOString(),
        applies_to_models: ["x-high"],
      },
    ],
  });
  const adapter = () => ({
    id: "agy",
    prepareProcessing: vi.fn(async () => ({
      ...prepared("standard", "unknown"),
      model: "x-high",
      receipt: { ...prepared("standard", "unknown").receipt, submittedNative: "x-high" },
    })),
  });
  /** Each case: cooled route, declared modes, the send's preference, served? */
  const cases = [
    [
      "a declared key route is not held by the session's cooldown",
      "vendor_native",
      both,
      "api_key",
      true,
    ],
    ["the key's own cooldown still refuses it", "managed_api_key", both, "api_key", false],
    [
      "an unknown declaration keeps every route's limit",
      "vendor_native",
      undefined,
      "api_key",
      false,
    ],
    [
      "a preference the lane cannot accept names no route",
      "managed_api_key",
      ["api_key"],
      "subscription",
      false,
    ],
  ] as const;

  it.each(cases)(
    "lane before start: %s",
    async (_name, cooledRoute, declared, preference, served) => {
      const snapshots = [cooled(cooledRoute)];
      const route = {
        adapter: adapter(),
        quotaAdmission: { model: "family/x", profile: null },
        authRouteEstimate: null,
        authModes: declared && [...declared],
        settings: null,
      } as unknown as RoutedAdapter;
      const seam = {
        memberBlock: (h: string, d: Mode | null, modes?: Mode[]) =>
          familyMemberBlock(() => snapshots, h, d, modes),
        reselect: async () => null,
        subject: async () => ({}),
      } as never;
      // The preference rides the lane's config, exactly as its sends resolve it.
      const config = GlobalConfig.parse({ harnesses: { agy: { auth_preference: preference } } });
      const input = { repoRoot: "/fixture", effort: "high" } as unknown as RunInput;
      const refused = await prepareRoutedProcessing(
        [route],
        input,
        "/f",
        config,
        budget,
        undefined,
        "allowed",
        seam,
      );
      expect(refused).toHaveLength(served ? 0 : 1);
      expect(route.processing?.receipt.submittedNative).toBe(served ? "x-high" : undefined);
    },
  );

  it.each(cases)("reviewer seat: %s", async (_name, cooledRoute, declared, preference, served) => {
    const reviewer = {
      adapter: adapter(),
      providerFamily: "google",
      requestedModel: "family/x",
      requestedEffort: "high",
      authPreference: preference,
      authModes: declared && [...declared],
      credentialProfile: null,
      profilePinned: false,
    } as unknown as ReviewerSpec;
    const families = { snapshots: () => [cooled(cooledRoute)], resolve: async () => null };
    const input = { repoRoot: "/fixture" } as RunInput;
    const prepare = prepareReviewerProcessing(
      [reviewer],
      input,
      GlobalConfig.parse({}),
      budget,
      families,
    );
    if (served) expect((await prepare)[0]?.processing?.receipt.submittedNative).toBe("x-high");
    else await expect(prepare).rejects.toThrow(/the default credentials \(agy\) cannot send/);
  });
});

describe("a lane's catalog is read on the source its send's preference names", () => {
  const budget = { kind: "finite" as const, maxUsd: 1 };
  /** A Cursor-shaped catalog: an explicit subscription reads the session's own
   * list; any other preference reads the API key's list (harness-cursor's rule
   * for a lane whose key is present), which lacks this family. */
  const catalogs = { subscription: ["x-high"], key: ["x-low"] };
  const adapter = () => ({
    id: "cursor",
    prepareProcessing: vi.fn(async (spec: HarnessProcessingSpec) => {
      const source = spec.authPreference === "subscription" ? "subscription" : "key";
      const member = catalogs[source].find((id) => id.endsWith(`-${spec.effort}`));
      if (!member)
        throw new ModelFamilyUnresolvedError(`the ${source} catalog lists no "${spec.model}"`);
      return {
        ...prepared("standard", "unknown"),
        model: member,
        receipt: { ...prepared("standard", "unknown").receipt, submittedNative: member },
      };
    }),
  });
  // [case, run preference, harness preference, admission, the send's preference]
  const cases = [
    [
      "the harness setting under an unset run preference",
      undefined,
      "subscription",
      {},
      "subscription",
    ],
    ["the harness setting under a thread turn's auto", "auto", "subscription", {}, "subscription"],
    [
      "the run's explicit choice over the harness setting",
      "api_key",
      "subscription",
      {},
      "api_key",
    ],
    [
      "a verified native pin over the run's key",
      "api_key",
      null,
      { pinnedNative: true },
      "subscription",
    ],
    [
      "the pool key a profileless admission chose",
      undefined,
      "subscription",
      { route: "managed_api_key" },
      "api_key",
    ],
  ] as const;

  it.each(cases)("%s", async (_name, run, harness, admission, sent) => {
    const route = {
      adapter: adapter(),
      quotaAdmission: { model: "family/x", profile: null, route: "vendor_native", ...admission },
      authRouteEstimate: "local_session",
      settings: null,
    } as unknown as RoutedAdapter;
    const config = GlobalConfig.parse(
      harness ? { harnesses: { cursor: { auth_preference: harness } } } : {},
    );
    const input = { repoRoot: "/fixture", effort: "high", authPreference: run } as RunInput;
    await prepareRoutedProcessing([route], input, "/f", config, budget, undefined, "allowed");
    const read = route.adapter.prepareProcessing as ReturnType<typeof adapter>["prepareProcessing"];
    expect(read.mock.calls.map(([spec]) => spec.authPreference)).toEqual([sent]);
    // The member is the one the send's own catalog lists, or none when that list lacks it.
    expect(route.processing?.receipt.submittedNative).toBe(
      sent === "subscription" ? "x-high" : undefined,
    );
  });
});
