import { describe, expect, it, vi } from "vitest";
import { BudgetLedger, attemptCostEvidence } from "@claudexor/budget";
import type { HarnessRunSpec, QuotaSnapshot } from "@claudexor/schema";
import { admitPreparedProcessing } from "@claudexor/core";
import {
  admitFamilyMember,
  familyMemberBlock,
  preferenceRoute,
  withReviewerFamilyGate,
} from "./family-account-admission.js";
import { admitCurrentProfileDispatch } from "./modelGovernance.js";
import { bindProcessingAdmission } from "./processing-dispatch.js";

const included = { nativeMode: null, kind: "included", source: "fixture" } as const;
const specOf = (profile: unknown = null, auth_preference?: "auto" | "subscription" | "api_key") =>
  ({
    credential_profile: profile,
    auth_preference,
    processing_cost_basis: included,
    extra: {} as Record<string, unknown>,
  }) as unknown as HarnessRunSpec;
const route = (diagnosticGeneration: "allowed" | "forbidden", pinned = false) => ({
  diagnosticGeneration,
  quotaAdmission: { profile: null, ...(pinned ? { pinnedNative: true as const } : {}) },
});

describe("a withheld $0 Ask prices each send by that send's own proof", () => {
  const withheld = route("forbidden");
  const pin = route("forbidden", true);
  const named = { profile_id: "p", credential_kind: "config_dir_login" };
  const verified = { ...withheld, billingVerificationForProfile: async () => "passed" as const };
  const localOnly = { ...pin, billingVerificationForProfile: async () => "not_run" as const };
  it.each([
    ["unverified login", specOf(), withheld, "unknown", "unknown"],
    ["native pin", specOf(null, "subscription"), pin, "subscription_entitlement", "included"],
    ["allowed diagnostics", specOf(), route("allowed"), undefined, "included"],
    ["verified account", specOf(named), verified, "subscription_entitlement", "included"],
    ["pin left for key", specOf(null, "api_key"), pin, "unknown", "unknown"],
    ["pin without preference", specOf(), pin, "unknown", "unknown"],
    ["local account", specOf(named, "subscription"), localOnly, "unknown", "unknown"],
  ] as const)("%s", async (_label, spec, admission, billing, kind) => {
    await admitCurrentProfileDispatch(admission, spec);
    expect(spec.extra["routeBillingKnowledge"]).toBe(billing);
    expect(spec.processing_cost_basis?.kind).toBe(kind);
  });

  it("reprices even a send with no receipt by its own verdict, never by the earlier lease", async () => {
    const ledger = new BudgetLedger({ kind: "finite", maxUsd: 0 });
    const lease = ledger.reserve({
      taskId: "task",
      attemptId: "a01",
      intent: "explain",
      harnessId: "claude",
      cost: attemptCostEvidence("claude", "a01", 0, "subscription_entitlement"),
    }).lease!;
    const reprice = vi.spyOn(ledger, "repriceReservedLease");
    const native = { ...specOf(null, "subscription"), processing_cost_basis: undefined };
    bindProcessingAdmission(native, ledger, lease, "claude", "a01");
    await admitCurrentProfileDispatch(pin, native);
    const keyed = { ...native, extra: { ...native.extra }, auth_preference: "api_key" as const };
    await expect(admitCurrentProfileDispatch(pin, keyed)).rejects.toMatchObject({
      code: "finite_zero",
    });
    expect(reprice.mock.calls.map(([id, cost]) => [id, cost.billing])).toEqual([
      [lease.lease_id, "subscription_entitlement"],
      [lease.lease_id, "unknown"],
    ]);
  });
});

describe("an Auto send without a row is metered once its lane was admitted on the API key", () => {
  // Claude's receipt for such a send at $0: ordinary speed, payer unknown.
  const ordinarySpeed = {
    processing: {
      requested: null,
      submitted: "standard",
      submittedNative: "fastMode=false",
      observed: "unknown",
      observedNative: [],
      reason: null,
      source: "fixture",
    },
    processing_cost_basis: { nativeMode: "fastMode=false", kind: "unknown", source: "fixture" },
  } satisfies Pick<HarnessRunSpec, "processing" | "processing_cost_basis">;
  it.each([
    { route: "managed_api_key", receipt: false, billed: ["metered"] },
    { route: "managed_api_key", receipt: true, billed: ["unknown"] },
    { route: "vendor_native", receipt: false, billed: [] },
    { route: "vendor_native", receipt: true, billed: ["subscription_entitlement"] },
  ] as const)("$route, receipt=$receipt", async ({ route, receipt, billed }) => {
    for (const maxUsd of [0, 1]) {
      const ledger = new BudgetLedger({ kind: "finite", maxUsd });
      // The lease and the run's own estimate both repeat the harness's last attempt.
      const lease = ledger.reserve({
        taskId: "task",
        attemptId: "a01",
        intent: "implement",
        harnessId: "claude",
        cost: attemptCostEvidence("claude", "a01", 0, "subscription_entitlement"),
      }).lease!;
      const reprice = vi.spyOn(ledger, "repriceReservedLease");
      const spec = {
        ...specOf(null, "auto"),
        processing_cost_basis: undefined,
        ...(receipt ? ordinarySpeed : {}),
      } as HarnessRunSpec;
      spec.extra["routeBillingKnowledge"] = () => "subscription_entitlement";
      bindProcessingAdmission(spec, ledger, lease, "claude", "a01");
      const sent = admitCurrentProfileDispatch(
        { diagnosticGeneration: "allowed", quotaAdmission: { profile: null, route } },
        spec,
      );
      if (route === "managed_api_key" && maxUsd === 0)
        await expect(sent).rejects.toMatchObject({ code: "finite_zero" });
      else await expect(sent, `cap=${maxUsd}`).resolves.toBeUndefined();
      expect(
        reprice.mock.calls.map(([, cost]) => cost.billing),
        `cap=${maxUsd}`,
      ).toEqual(billed);
    }
  });
});

describe("a dispatch admitted as the only native send (#818)", () => {
  it("tells the adapter to start no further vendor process, and only that dispatch", async () => {
    const single = specOf();
    await admitCurrentProfileDispatch(
      { quotaAdmission: { profile: null, recentTimeout: true } },
      single,
    );
    expect(single.extra["singleNativeDispatch"]).toBe(true);
    // A later dispatch of a copied spec without that admission drops it.
    const later = { ...single, extra: { ...single.extra } } as HarnessRunSpec;
    await admitCurrentProfileDispatch({ quotaAdmission: { profile: null } }, later);
    expect(later.extra["singleNativeDispatch"]).toBeUndefined();
  });

  function thirdPartyCooldown(): QuotaSnapshot {
    const resetsAt = new Date(Date.now() + 3_600_000).toISOString();
    return {
      subject: {
        harness: "agy",
        credential_route: "vendor_native",
        plan_label: null,
        subject_id: "agy-1",
      },
      source: "agy_rate_limit",
      observed_at: new Date().toISOString(),
      freshness: "fresh",
      constraints: [
        {
          id: "cooldown:third-party",
          label: "Third-party quota",
          applies_to_models: null,
          applies_to_model_prefixes: ["claude-", "gpt-"],
          used_ratio: null,
          window_seconds: null,
          resets_at: resetsAt,
          cooldown_until: resetsAt,
        },
      ],
    };
  }

  it("rechecks the resolved family member and explicit models against live profile quotas", async () => {
    const windows: QuotaSnapshot[] = [];
    const snapshots = () => windows;
    const check = familyMemberBlock(snapshots, "agy", "local_session");
    const member = "gemini-4-carbon-high";
    const family = admitFamilyMember(
      {
        ...specOf({ profile_id: "agy-1", credential_kind: "config_dir_login" }),
        model_hint: "family/gemini-4-carbon",
      },
      member,
      check,
    );
    await expect(admitPreparedProcessing(family)).resolves.toBeUndefined();
    const claudeOnA = admitFamilyMember(
      {
        ...specOf({ profile_id: "agy-1", credential_kind: "config_dir_login" }),
        model_hint: "claude-sonnet-5-5-high",
      },
      "claude-sonnet-5-5-high",
      check,
    );
    const geminiOnA = admitFamilyMember(
      {
        ...specOf({ profile_id: "agy-1", credential_kind: "config_dir_login" }),
        model_hint: "gemini-4-carbon-high",
      },
      "gemini-4-carbon-high",
      check,
    );
    const claudeOnB = admitFamilyMember(
      {
        ...specOf({ profile_id: "agy-2", credential_kind: "config_dir_login" }),
        model_hint: "claude-sonnet-5-5-high",
      },
      "claude-sonnet-5-5-high",
      check,
    );

    // Parallel 429 lands on profile agy-1 for claude-*/gpt-* after Turn 0:
    const cooldown = thirdPartyCooldown();
    windows.push(cooldown);
    await expect(admitPreparedProcessing(claudeOnA)).rejects.toThrow("claude-sonnet-5-5-high");
    await expect(admitPreparedProcessing(geminiOnA)).resolves.toBeUndefined();
    await expect(admitPreparedProcessing(claudeOnB)).resolves.toBeUndefined();

    // Reviewer gate enforces the same live quota check on explicit reviewer models too.
    const admitted: HarnessRunSpec[] = [];
    const gated = withReviewerFamilyGate(
      {
        reviewers: [
          {
            adapter: { id: "agy" } as never,
            providerFamily: "google",
            requestedModel: "claude-sonnet-5-5-high",
          },
        ],
        onBeforeDispatch: async (_index: number, actual: HarnessRunSpec) => {
          admitted.push(actual);
        },
      },
      snapshots,
    );
    await expect(gated.onBeforeDispatch!(0, claudeOnA)).rejects.toThrow("claude-sonnet-5-5-high");
    await expect(gated.onBeforeDispatch!(0, geminiOnA)).resolves.toBeUndefined();
    await expect(gated.onBeforeDispatch!(0, claudeOnB)).resolves.toBeUndefined();
    expect(admitted).toEqual([geminiOnA, claudeOnB]);

    // A later window on the same account covers only the resolved Gemini member.
    windows.push({
      ...cooldown,
      constraints: [
        {
          ...cooldown.constraints[0]!,
          id: "cooldown:gemini",
          label: "Gemini",
          applies_to_models: [member],
          applies_to_model_prefixes: [],
        },
      ],
    });
    await expect(admitPreparedProcessing(family)).rejects.toThrow(
      'cannot send "gemini-4-carbon-high", the member its family selector resolved to',
    );
  });

  it("judges an implicit model's continuation by the model its confirmed conversation reported", async () => {
    const cooldown = thirdPartyCooldown();
    const snapshots = () => [cooldown];
    const check = familyMemberBlock(snapshots, "agy", "local_session");
    let budget = 0;
    const implicitOn = (profile: string) => {
      const base = specOf({ profile_id: profile, credential_kind: "config_dir_login" });
      base.extra["processingAdmission"] = () => {
        budget += 1;
      };
      // No model named: the initial dispatch's own judgement is unchanged (unknown model).
      return admitFamilyMember(base, null, check);
    };
    const onA = implicitOn("agy-1");
    expect(budget).toBe(0);
    // Without a confirmed model fact the implicit send stays unjudged (the gap this closes).
    await expect(admitPreparedProcessing(onA)).resolves.toBeUndefined();
    expect(budget).toBe(1);
    await expect(
      admitPreparedProcessing(onA, { confirmedModel: "claude-sonnet-5-5-high" }),
    ).rejects.toThrow('cannot send "claude-sonnet-5-5-high"');
    expect(budget).toBe(1);
    // Gemini on the same profile and Claude on another profile still continue.
    await expect(
      admitPreparedProcessing(onA, { confirmedModel: "gemini-4-carbon-high" }),
    ).resolves.toBeUndefined();
    await expect(
      admitPreparedProcessing(implicitOn("agy-2"), { confirmedModel: "claude-sonnet-5-5-high" }),
    ).resolves.toBeUndefined();
    expect(budget).toBe(3);
    // A resolved model is never replaced by the fact (explicit Gemini stays Gemini).
    const explicitGemini = admitFamilyMember(
      {
        ...specOf({ profile_id: "agy-1", credential_kind: "config_dir_login" }),
        model_hint: "gemini-4-carbon-high",
      },
      "gemini-4-carbon-high",
      check,
    );
    await expect(
      admitPreparedProcessing(explicitGemini, { confirmedModel: "claude-sonnet-5-5-high" }),
    ).resolves.toBeUndefined();

    // Reviewer seat with an implicit model: the same fact, through the same admission call.
    const reviewed: HarnessRunSpec[] = [];
    const gated = withReviewerFamilyGate(
      {
        reviewers: [{ adapter: { id: "agy" } as never, providerFamily: "google" }],
        onBeforeDispatch: async (_index: number, actual: HarnessRunSpec) => {
          reviewed.push(actual);
        },
      },
      snapshots,
    );
    const seat = specOf({ profile_id: "agy-1", credential_kind: "config_dir_login" });
    seat.extra["processingAdmission"] = (actual: HarnessRunSpec) =>
      gated.onBeforeDispatch!(0, actual);
    await expect(admitPreparedProcessing(seat)).resolves.toBeUndefined();
    await expect(
      admitPreparedProcessing(seat, { confirmedModel: "claude-sonnet-5-5-high" }),
    ).rejects.toThrow('cannot send "claude-sonnet-5-5-high"');
    await expect(
      admitPreparedProcessing(seat, { confirmedModel: "gemini-4-carbon-high" }),
    ).resolves.toBeUndefined();
    expect(reviewed).toHaveLength(2);
  });

  const until = new Date(Date.now() + 60_000).toISOString();
  const cooldownOn = (
    route: "vendor_native" | "managed_api_key",
    subject: string | null = null,
  ): QuotaSnapshot => ({
    subject: { harness: "lane", credential_route: route, plan_label: null, subject_id: subject },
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
        cooldown_until: until,
      },
    ],
  });
  /** A fictional lane manifest's declared `auth_modes` (capability, not readiness). */
  const both: Array<"local_session" | "api_key"> = ["local_session", "api_key"];
  const keyOnly: Array<"api_key"> = ["api_key"];
  const nativeOnly: Array<"local_session"> = ["local_session"];

  it("keys the default subject by the route the send rides when the readiness estimate is unknown (#121)", async () => {
    let snapshots: QuotaSnapshot[] = [cooldownOn("vendor_native")];
    // A degraded configured key leaves the estimate unknown (estimateEffectiveAuthRoute → null);
    // the manifest declares both modes, so the explicit preference selects one.
    const check = familyMemberBlock(() => snapshots, "lane", null, both);
    // Negative: an explicit api_key send never rides the subscription session, at dispatch
    // or on any later native send of the same call.
    const keyed = admitFamilyMember(specOf(null, "api_key"), null, check);
    await expect(admitPreparedProcessing(keyed)).resolves.toBeUndefined();
    // Positive: the same cooldown still refuses a subscription send before anything is sent.
    expect(() => admitFamilyMember(specOf(null, "subscription"), null, check)).toThrow(
      /the default credentials \(lane\) cannot send this request/,
    );
    // Positive: the key's own cooldown refuses the key route, including a continuation send.
    snapshots = [cooldownOn("managed_api_key")];
    await expect(admitPreparedProcessing(keyed)).rejects.toThrow(/cannot send this request/);
    // A named row keeps its own credential kind: a preference never moves a cooled
    // row's verdict to another route.
    snapshots = [cooldownOn("vendor_native", "row")];
    expect(
      check({ profile_id: "row", credential_kind: "config_dir_login" } as never, null, {
        authPreference: "api_key",
      }),
    ).not.toBeNull();
  });

  it("never lets a preference the lane cannot accept hide the limit of the route it rides", async () => {
    // The route a preference names exists only where the manifest declares its mode.
    expect(preferenceRoute("api_key", both)).toBe("api_key");
    expect(preferenceRoute("subscription", both)).toBe("local_session");
    expect(preferenceRoute("subscription", keyOnly)).toBeNull();
    expect(preferenceRoute("api_key", nativeOnly)).toBeNull();
    expect(preferenceRoute("subscription", [])).toBeNull();
    expect(preferenceRoute("api_key", null)).toBeNull();
    expect(preferenceRoute("auto", both)).toBeNull();

    // A key-only lane sends `subscription` on its key: the key's cooldown refuses the
    // first send, and a continuation of an admitted send refuses with the same verdict.
    // An unknown declaration (no manifest snapshot) is held to every route the same way.
    let snapshots: QuotaSnapshot[] = [];
    for (const declared of [keyOnly, undefined]) {
      snapshots = [];
      const check = familyMemberBlock(() => snapshots, "lane", null, declared);
      const admitted = admitFamilyMember(specOf(null, "subscription"), null, check);
      snapshots = [cooldownOn("managed_api_key")];
      let first: unknown;
      try {
        admitFamilyMember(specOf(null, "subscription"), null, check);
      } catch (error) {
        first = error;
      }
      expect((first as Error).message).toMatch(/the default credentials \(lane\) cannot send/);
      await expect(admitPreparedProcessing(admitted)).rejects.toThrow((first as Error).message);
    }

    // Symmetric: a native-only lane sends `api_key` on its session, under that session's limit.
    snapshots = [cooldownOn("vendor_native")];
    const native = familyMemberBlock(() => snapshots, "lane", null, nativeOnly);
    expect(() => admitFamilyMember(specOf(null, "api_key"), null, native)).toThrow(
      /cannot send this request/,
    );
    // ... and a named row still decides by its own kind, never another subject's window.
    expect(
      native({ profile_id: "row", credential_kind: "api_key" } as never, null, {
        authPreference: "api_key",
      }),
    ).toBeNull();
  });

  it("judges a profile-less reviewer seat by the route its declared modes let its preference name", async () => {
    let snapshots: QuotaSnapshot[] = [];
    const admitted: HarnessRunSpec[] = [];
    const seat = (authModes?: Array<"local_session" | "api_key">) =>
      withReviewerFamilyGate(
        {
          reviewers: [{ adapter: { id: "lane" } as never, providerFamily: "google", authModes }],
          onBeforeDispatch: async (_index: number, actual: HarnessRunSpec) => {
            admitted.push(actual);
          },
        },
        () => snapshots,
      ).onBeforeDispatch!;
    // Positive: a seat whose manifest declares both modes sends its explicit route past the
    // other route's cooldown.
    for (const [cooled, preference] of [
      ["managed_api_key", "subscription"],
      ["vendor_native", "api_key"],
    ] as const) {
      snapshots = [cooldownOn(cooled)];
      const actual = specOf(null, preference);
      await expect(seat(both)(0, actual)).resolves.toBeUndefined();
      expect(admitted.splice(0)).toMatchObject([
        { auth_preference: preference, credential_profile: null },
      ]);
    }
    // Negative: the route's own cooldown, an unknown declaration, and a preference the seat
    // cannot accept each keep the limit; a named row decides by its own kind.
    const refusals = [
      ["vendor_native", both, specOf(null, "subscription")],
      ["managed_api_key", both, specOf(null, "api_key")],
      ["vendor_native", undefined, specOf(null, "api_key")],
      ["managed_api_key", keyOnly, specOf(null, "subscription")],
      ["vendor_native", nativeOnly, specOf(null, "api_key")],
      [
        "vendor_native",
        both,
        specOf({ profile_id: "row", credential_kind: "config_dir_login" }, "api_key"),
      ],
    ] as const;
    for (const [cooled, modes, spec] of refusals) {
      snapshots = [cooldownOn(cooled, spec.credential_profile ? "row" : null)];
      await expect(seat(modes && [...modes])(0, spec)).rejects.toThrow(/cannot send this request/);
      expect(admitted).toHaveLength(0);
    }
  });

  it("never spends shared processingAdmission on an already-cancelled step", async () => {
    let called = 0;
    const ac = new AbortController();
    ac.abort();
    const spec = specOf({ profile_id: "agy-1", credential_kind: "config_dir_login" });
    spec.extra["abortSignal"] = ac.signal;
    spec.extra["processingAdmission"] = async () => {
      called += 1;
      throw new Error("should not run");
    };
    await expect(admitPreparedProcessing(spec)).resolves.toBeUndefined();
    expect(called).toBe(0);
  });
});
