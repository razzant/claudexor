import { describe, expect, it } from "vitest";
import type { HarnessRunSpec } from "@claudexor/schema";
import { admitPreparedProcessing } from "@claudexor/core";
import {
  admitFamilyMember,
  bindFamilyMemberAdmission,
  familyMemberBlock,
  withReviewerFamilyGate,
} from "./family-account-admission.js";
import type { QuotaSnapshot } from "@claudexor/schema";
import { admitCurrentProfileDispatch } from "./modelGovernance.js";
import { bindProcessingAdmission } from "./processing-dispatch.js";

const included = { nativeMode: null, kind: "included", source: "fixture" } as const;
const specOf = (profile: unknown = null, auth_preference?: "subscription" | "api_key") =>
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
  it("never lets a receipt's included class stand for an unverified base login", async () => {
    const spec = specOf();
    await admitCurrentProfileDispatch(route("forbidden"), spec);
    expect(spec.extra["routeBillingKnowledge"]).toBe("unknown");
    expect(spec.processing_cost_basis?.kind).toBe("unknown");
  });

  it("keeps the vendor-verified native pin included on a send strictly on that login", async () => {
    const spec = specOf(null, "subscription");
    await admitCurrentProfileDispatch(route("forbidden", true), spec);
    expect(spec.extra["routeBillingKnowledge"]).toBe("subscription_entitlement");
    expect(spec.processing_cost_basis?.kind).toBe("included");
  });

  it("leaves an allowed Ask and a named account's own verification untouched", async () => {
    const allowed = specOf();
    await admitCurrentProfileDispatch(route("allowed"), allowed);
    expect(allowed.extra["routeBillingKnowledge"]).toBeUndefined();
    expect(allowed.processing_cost_basis?.kind).toBe("included");
    const named = specOf({ profile_id: "p", credential_kind: "config_dir_login" });
    await admitCurrentProfileDispatch(
      { ...route("forbidden"), billingVerificationForProfile: async () => "passed" as const },
      named,
    );
    expect(named.extra["routeBillingKnowledge"]).toBe("subscription_entitlement");
    expect(named.processing_cost_basis?.kind).toBe("included");
  });

  it("prices a send that left the pinned login, or a row with only a local login, as unknown", async () => {
    const left = [specOf(null, "api_key"), specOf(null)];
    for (const spec of left) await admitCurrentProfileDispatch(route("forbidden", true), spec);
    const local = specOf({ profile_id: "p", credential_kind: "config_dir_login" }, "subscription");
    await admitCurrentProfileDispatch(
      {
        ...route("forbidden", true),
        billingVerificationForProfile: async () => "not_run" as const,
      },
      local,
    );
    for (const spec of [...left, local]) {
      expect(spec.extra["routeBillingKnowledge"]).toBe("unknown");
      expect(spec.processing_cost_basis?.kind).toBe("unknown");
    }
  });

  it("reprices even a send with no receipt by its own verdict, never by the earlier lease", async () => {
    const priced: string[] = [];
    const ledger = {
      repriceReservedLease: (lease: string, cost: { billing: string }) => {
        priced.push(`${lease}:${cost.billing}`);
        return { granted: true };
      },
      markPhysicalDispatchStarted: () => {},
    };
    for (const auth of ["subscription", "api_key"] as const) {
      const spec = { ...specOf(null, auth), processing_cost_basis: undefined };
      const reserved = { lease_id: "lease", cost: { estimatedUsd: null } };
      bindProcessingAdmission(spec, ledger as never, reserved as never, "claude", "a01");
      await admitCurrentProfileDispatch(route("forbidden", true), spec);
    }
    // The strict pin reprices as included; the send that left it as unknown, which $0 refuses.
    expect(priced).toEqual(["lease:subscription_entitlement", "lease:unknown"]);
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
    // Explicit singleNativeDispatch (e.g. bounded max_turns: 1 summary pass) is preserved too.
    const summarySpec = specOf();
    await admitCurrentProfileDispatch(
      { quotaAdmission: { profile: null }, singleNativeDispatch: true },
      summarySpec,
    );
    expect(summarySpec.extra["singleNativeDispatch"]).toBe(true);
    // A later dispatch of a copied spec without that admission drops it.
    const later = { ...single, extra: { ...single.extra } } as HarnessRunSpec;
    await admitCurrentProfileDispatch({ quotaAdmission: { profile: null } }, later);
    expect(later.extra["singleNativeDispatch"]).toBeUndefined();
  });

  it("re-checks resolved family member quota through processingAdmission on continuation sends", async () => {
    let blocked = false;
    const base = specOf({ profile_id: "agy-1", credential_kind: "config_dir_login" });
    const bound = bindFamilyMemberAdmission(base, "gemini-4-carbon-high", (_profile, member) =>
      blocked ? new Error(`quota blocked for ${member}`) : null,
    );
    await expect(admitPreparedProcessing(bound)).resolves.toBeUndefined();
    blocked = true;
    await expect(admitPreparedProcessing(bound)).rejects.toThrow(
      "quota blocked for gemini-4-carbon-high",
    );
  });

  it("re-checks live (profile, model) quota for explicit model ids while free Gemini and another profile continue", async () => {
    const resetsAt = new Date(Date.now() + 3_600_000).toISOString();
    let cooled = false;
    const snapshots = (): QuotaSnapshot[] =>
      cooled
        ? [
            {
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
            },
          ]
        : [];
    const check = familyMemberBlock(snapshots, "agy", "local_session");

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
    cooled = true;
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
