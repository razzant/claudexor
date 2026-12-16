import { describe, expect, it, vi } from "vitest";
import { BudgetLedger } from "@claudexor/budget";
import type { HarnessAdapter } from "@claudexor/core";
import { CredentialProfile, HarnessRunSpec, type CreditAdmission } from "@claudexor/schema";
import { attemptTelemetryRecord, createAttemptTelemetry } from "./attemptTelemetry.js";
import { settleGrantedAttemptLease, observeAttemptUsageEvent } from "./attemptUsageCost.js";
import { bindProcessingAdmission, ProcessingBudgetAdmissionError } from "./processing-dispatch.js";
import {
  admitRunCreditDispatch,
  AccountCreditDispatchRefusal,
  creditCostEvidence,
} from "./run-credit-dispatch.js";
import { OrchestratorCredentials } from "./orchestrator-credentials.js";
import { loadConfig } from "@claudexor/config";

const profile = CredentialProfile.parse({
  profile_id: "credits",
  harness_id: "codex",
  display_name: "Synthetic account",
  credential_kind: "config_dir_login",
  isolation_locator: "/fixture/codex",
});
const admission: CreditAdmission = {
  profileId: profile.profile_id,
  harnessId: "codex",
  client: "claudexor-test",
  payerId: "payer",
};
const resetsAt = () => new Date(Date.now() + 600_000).toISOString();

function setup(maxUsd = 1) {
  const ledger = new BudgetLedger({ kind: "finite", maxUsd });
  const lease = ledger.reserve({
    taskId: "t",
    harnessId: "codex",
    intent: "explain",
    cost: { ...creditCostEvidence(admission), billing: "subscription_entitlement" },
  }).lease!;
  const spec = HarnessRunSpec.parse({
    session_id: "s",
    intent: "explain",
    prompt: "example",
    cwd: "/fixture",
    model_hint: "m1",
    credential_profile: profile,
    auth_preference: "subscription",
  });
  bindProcessingAdmission(spec, ledger, lease, "codex", "a01");
  const telemetry = createAttemptTelemetry("off", false, "off", [], "m1");
  const send = vi.fn();
  let current: CreditAdmission | undefined = admission;
  const route = {
    adapter: { id: "codex" } as HarnessAdapter,
    knownModels: [],
    authRouteEstimate: "local_session" as const,
    quotaAdmission: { profile, model: "m1", credit: admission },
    settings: null,
    billingVerificationForProfile: async () => "passed" as const,
    readAccountCredits: (_p: typeof profile, _model: string | null, fingerprint?: string | null) =>
      fingerprint !== undefined && fingerprint !== "fingerprint" ? undefined : current,
  };
  const arm = () => admitRunCreditDispatch(route, spec, admission, telemetry);
  const dispatch = (fingerprint: string | null = "fingerprint") => {
    (spec.extra["beforeAccountCreditSend"] as (fingerprint: string | null) => void)(fingerprint);
    send();
  };
  const settle = () =>
    settleGrantedAttemptLease({
      ledger,
      leaseId: lease.lease_id,
      attemptId: "a01",
      harnessId: "codex",
      costUsd: 0,
      costEstimated: false,
      usageCost: telemetry.usageCost,
      preStreamFailureSource: "fixture",
    });
  return {
    ledger,
    lease,
    telemetry,
    spec,
    arm,
    dispatch,
    send,
    settle,
    revoke: () => {
      current = undefined;
    },
  };
}

describe("final native credit admission and owned attempt evidence", () => {
  it.each(["revoked", "other payer", "unconfirmed payer"] as const)(
    "never sends or records admission after %s",
    async (cause) => {
      const f = setup();
      await f.arm();
      if (cause === "revoked") f.revoke();
      const fingerprint =
        cause === "other payer"
          ? "different-binding"
          : cause === "unconfirmed payer"
            ? null
            : "fingerprint";
      expect(() => f.dispatch(fingerprint)).toThrow(AccountCreditDispatchRefusal);
      expect(f.send).not.toHaveBeenCalled();
      expect(attemptTelemetryRecord("a01", "codex", f.telemetry).credit_admissions).toBeUndefined();
    },
  );

  it("records each native send separately, and preserves unobserved debit after a priced stream or missing start", async () => {
    const f = setup();
    await f.arm();
    f.dispatch();
    // Even an adapter's included label cannot erase the admission; list-price truth remains valuation.
    const event = {
      type: "started" as const,
      session_id: f.spec.session_id,
      ts: new Date().toISOString(),
      credential_route: "vendor_native" as const,
      processing_cost_basis: { kind: "included" as const, source: "fixture", nativeMode: null },
    };
    const mode = observeAttemptUsageEvent(f.telemetry.usageCost, event, null);
    observeAttemptUsageEvent(
      f.telemetry.usageCost,
      {
        ...event,
        type: "usage",
        usage: { cost_usd: 0.15, cost_basis: { kind: "valuation", source: "fixture" } },
      },
      mode,
    );
    f.dispatch(); // Second exact native admission, including if no subsequent event arrives.
    expect(f.send).toHaveBeenCalledTimes(2);
    expect(attemptTelemetryRecord("a01", "codex", f.telemetry)).toMatchObject({
      credit_admissions: Array(2).fill({
        client: admission.client,
        harness_id: "codex",
        profile_id: profile.profile_id,
        payer_id: "payer",
      }),
      processing_cost_basis: { kind: "paid_credits", debit: "unobserved" },
      usage_cost: { cashKnowledge: "unknown", valuationUsd: 0.15 },
    });
    f.settle();
    expect(f.ledger.terminal()).toBe("cost_unverifiable");
  });

  it("checks the lease and the exact subject's in-run quota veto again at the physical boundary", async () => {
    const zero = setup(0);
    await zero.arm();
    expect(() => zero.dispatch()).toThrow(ProcessingBudgetAdmissionError);
    expect(zero.send).not.toHaveBeenCalled();
    const exhausted = setup();
    await exhausted.arm();
    const paid = exhausted.ledger.reserve({
      taskId: "other",
      harnessId: "codex",
      intent: "explain",
      cost: creditCostEvidence(admission),
    });
    expect(paid.granted).toBe(true);
    expect(() => exhausted.dispatch()).toThrow(ProcessingBudgetAdmissionError);
    expect(exhausted.send).not.toHaveBeenCalled();
    const cooled = setup();
    await cooled.arm();
    cooled.ledger.observe({
      harness_id: "codex",
      credential_route: "vendor_native",
      subject_id: profile.profile_id,
      ts: new Date().toISOString(),
      quality: "native",
      kind: "rate_limited",
      cooldown_until: resetsAt(),
    });
    expect(() => cooled.dispatch()).toThrow("cooldown");
    expect(cooled.send).not.toHaveBeenCalled();
  });

  it("keeps a built-in reviewer seat on ordinary subscription admission", async () => {
    const config = loadConfig("/fixture");
    config.global.credential_profiles = [profile];
    const snapshot = {
      subject: {
        harness: "codex",
        credential_route: "vendor_native" as const,
        plan_label: null,
        subject_id: profile.profile_id,
      },
      constraints: [
        {
          id: "codex:primary",
          label: "Included",
          used_ratio: 1,
          window_seconds: 3600,
          resets_at: resetsAt(),
          cooldown_until: null,
        },
      ],
      source: "codex_app_server" as const,
      freshness: "fresh" as const,
      observed_at: new Date().toISOString(),
    };
    const adapter = {
      id: "codex",
      probeCredentialProfile: async () => ({
        profile_id: profile.profile_id,
        harness_id: "codex",
        availability: "available",
        verification: "passed",
        verification_source: "local_store",
        last_verified_at: new Date().toISOString(),
      }),
    } as unknown as HarnessAdapter;
    const credentials = new OrchestratorCredentials({
      config: () => config,
      registry: () => new Map([["codex", adapter]]),
      quotaSnapshots: () => [snapshot],
      quotaAbsences: () => [],
      credentialUnusable: () => [],
      recordCredentialUnusable: () => {},
      preProgressRefusals: () => undefined,
      authPreferenceForHarness: () => "subscription",
    });
    await expect(
      credentials.preflightReviewerProfile({
        harnessId: "codex",
        repoRoot: "/fixture",
        model: "m1",
        authPreference: "subscription",
        credentialProfileId: profile.profile_id,
      }),
    ).rejects.toMatchObject({ code: "subscription_window_exhausted" });
  });
});
