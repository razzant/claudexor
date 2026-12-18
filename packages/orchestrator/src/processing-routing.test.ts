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
  type HarnessModelSpec,
  type HarnessProcessingSpec,
  type PreparedHarnessProcessing,
} from "@claudexor/core";
import { GlobalConfig, HarnessModel, HarnessRunSpec, type QuotaSnapshot } from "@claudexor/schema";
import { prepareAgyProcessing } from "../../harness-agy/src/processing.js";
import { cursorProcessingMethods } from "../../harness-cursor/src/processing.js";
import { prepareReviewerRunSpec } from "../../review/src/reviewerPreparation.js";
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
    ).toMatchObject({ billing: "unknown", knowledge: "unknown", estimatedUsd: null });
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
  const config = GlobalConfig.parse({});
  const budget = { kind: "finite" as const, maxUsd: 1 };

  it("defers a family without a routing-time receipt to dispatch", async () => {
    const prepareProcessing = vi.fn((spec: HarnessProcessingSpec) =>
      prepareAgyProcessing(spec, async () => []),
    );
    const route = {
      adapter: { id: "agy", prepareProcessing },
      quotaAdmission: { model: "family/x", profile: null },
      settings: null,
    } as unknown as RoutedAdapter;
    const input = { repoRoot: "/fixture", effort: "high" } as unknown as RunInput;
    const refused = await prepareRoutedProcessing(
      [route],
      input,
      "/fixture",
      config,
      budget,
      undefined,
      "allowed",
    );
    expect(prepareProcessing).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ model: "family/x", effort: "high" }),
    );
    expect(refused).toEqual([]);
    expect(route.processing).toBeUndefined();
    expect(route.processingIntent).toBeUndefined();
  });

  it.each([
    ["no paid fallback", "never", "high", "grok-4.7-high"],
    ["Fast allowed", "allowed", "high", "grok-4.7-high-fast"],
    ["no effort", "allowed", undefined, undefined],
  ] as const)(
    "preserves the deferred reviewer at dispatch (%s)",
    async (_case, paidFallback, effort, sent) => {
      const read = vi
        .fn<() => Promise<HarnessModel[]>>()
        .mockResolvedValueOnce([])
        .mockResolvedValue(
          ["grok-4.7-high", "grok-4.7-high-fast", "grok-4.7-low"].map((id) =>
            HarnessModel.parse({ id, origin: "live" }),
          ),
        );
      const methods = cursorProcessingMethods({ models: read, contexts: async () => [] });
      const prepareProcessing = vi.fn(methods.prepareProcessing!);
      const reviewer = {
        adapter: { id: "cursor", prepareProcessing },
        providerFamily: "cursor",
        requestedModel: effort ? "family/grok-4.7" : "family/x",
        ...(effort ? { requestedEffort: effort } : {}),
      } as unknown as ReviewerSpec;
      const original = { ...reviewer };
      const routingConfig =
        paidFallback === "never"
          ? GlobalConfig.parse({ routing: { paid_fallback: "never" } })
          : config;
      const seats = await prepareReviewerProcessing(
        [reviewer],
        { repoRoot: "/fixture", processingPreference: "fast" },
        routingConfig,
        budget,
      );
      expect(seats).toEqual([
        {
          ...original,
          processingPreference: "fast",
          processingAllowPaid: paidFallback !== "never",
        },
      ]);
      const seat = seats[0]!;
      expect(seat.processing).toBeUndefined();
      expect(read).toHaveBeenCalledTimes(effort ? 1 : 0);
      const final = prepareReviewerRunSpec(
        seat.adapter,
        HarnessRunSpec.parse({
          session_id: "review",
          intent: "review",
          prompt: "test",
          cwd: "/fixture",
          model_hint: seat.requestedModel,
          effort_hint: seat.requestedEffort ?? null,
          processing_preference: seat.processingPreference,
          processing_allow_paid: seat.processingAllowPaid,
        }),
      );
      if (sent) {
        expect((await final).spec.processing?.submittedNative).toBe(sent);
      } else {
        await expect(final).rejects.toBeInstanceOf(ModelFamilyUnresolvedError);
      }
      expect(prepareProcessing).toHaveBeenCalledTimes(2);
      expect(read).toHaveBeenCalledTimes(effort ? 2 : 0);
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
  // The key can offer a lower member or a different family entirely.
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
    const config = GlobalConfig.parse(
      harness ? { harnesses: { cursor: { auth_preference: harness } } } : {},
    );
    const input = { repoRoot: "/fixture", effort: "high", authPreference: run } as RunInput;
    for (const keyModel of sent === "api_key" ? ["x-low", "y-low"] : ["x-low"]) {
      const read = vi.fn(async (spec?: HarnessModelSpec) => [
        HarnessModel.parse({
          id: spec?.authPreference === "subscription" ? "x-high" : keyModel,
          origin: "live",
        }),
      ]);
      const route = {
        adapter: {
          id: "cursor",
          ...cursorProcessingMethods({ models: read, contexts: async () => [] }),
        },
        quotaAdmission: { model: "family/x", profile: null, route: "vendor_native", ...admission },
        authRouteEstimate: "local_session",
        settings: null,
      } as unknown as RoutedAdapter;
      const refused = await prepareRoutedProcessing(
        [route],
        input,
        "/f",
        config,
        budget,
        undefined,
        "allowed",
      );
      expect(read.mock.calls.map(([spec]) => spec?.authPreference)).toEqual([sent]);
      expect(refused).toEqual([]);
      if (keyModel === "y-low") expect(route.processing).toBeUndefined();
      else if (sent === "api_key") {
        expect(route.processing?.receipt.submittedNative).toBe("x-low");
        expect(route.processing?.effort).toMatchObject({
          requested: "high",
          submitted: "low",
          resolution: "downward",
        });
      } else expect(route.processing?.receipt.submittedNative).toBe("x-high");
    }
  });
});
