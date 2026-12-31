import { expect, it, vi } from "vitest";
import { createClaudeAdapter, createClaudeModelAdapter } from "@claudexor/harness-claude";
import { resolveAccountForRun, type AccountResolutionContext } from "@claudexor/orchestrator";
import { HarnessRunSpec, type CredentialProfile } from "@claudexor/schema";
import { createAttemptTelemetry } from "../../orchestrator/src/attemptTelemetry.js";
import {
  AccountCreditDispatchRefusal,
  admitRunCreditDispatch,
} from "../../orchestrator/src/run-credit-dispatch.js";
import { creditForProfile } from "./credit-admission.js";
import { createModelAccountAdmission } from "./model-account-admission.js";
import { modelCreditFor, modelCreditGate } from "./model-credit-admission.js";
import { ModelLoginReadiness } from "./model-login-readiness.js";
import {
  approval,
  claudeCreditFixture,
  model,
  target,
} from "./test-support/claude-credit-fixture.js";

const ready: NonNullable<AccountResolutionContext["probe"]> = async (profile) => ({
  profile_id: profile.profile_id,
  harness_id: profile.harness_id,
  availability: "available",
  verification: "passed",
  verification_source: "local_store",
  last_verified_at: null,
  detail: "fixture",
});

async function fixture() {
  const f = claudeCreditFixture();
  f.policy({ rotation_eligible: ["a"], accounts: { b: { role: "reserve" } } });
  await f.registry.refresh();
  const grant = approval(await f.set());
  const recover = () => {
    f.state.now++;
    f.state.usage.get("b")!.five_hour = { utilization: 10 };
    return f.registry.refresh(target("b"));
  };
  const choice = (pin = false) => {
    const captured = f.config();
    const quota = { ...f.registry.read(), ...f.registry.readAdmission() };
    const read = (profile: CredentialProfile, requested: string | null) =>
      creditForProfile(f.registry, grant, profile, requested, captured, pin ? "a" : null);
    const ctx: AccountResolutionContext = {
      harnessId: "claude",
      registry: captured.credential_profiles,
      policy: captured.harnesses.claude!.profile_policy,
      quota,
      snapshots: quota.snapshots,
      unusable: [],
      probe: ready,
      pinnedProfile: pin ? captured.credential_profiles[0]! : null,
      boundProfileId: "b",
      threadId: "thread",
      model,
      defaultRoute: "local_session",
      nativeCredentialsDisabled: false,
      authPreference: "subscription",
      creditAdmission: read,
      notePoolApiKeyRoute: () => {},
      emit: () => {},
    };
    return { ctx, read };
  };
  return { ...f, grant, recover, choice };
}

it("rechecks a ready binding outside the rotation list before selecting a payer", async () => {
  const f = await fixture();
  const { ctx } = f.choice();
  ctx.probe = async (profile) => {
    if (profile.profile_id === "a") await f.recover();
    return ready(profile);
  };
  await expect(resolveAccountForRun(ctx)).rejects.toMatchObject({
    code: "credential_pool_exhausted",
  });
  expect(await resolveAccountForRun(f.choice().ctx)).toMatchObject({ profile_id: "b" });
});

it("vetoes the paid run at launch when the off-list binding recovers after selection", async () => {
  const f = await fixture();
  const { ctx, read } = f.choice();
  const profile = (await resolveAccountForRun(ctx))!;
  const plan = read(profile, model)!;
  expect(plan).toMatchObject({ profileId: "a" });
  const spec = HarnessRunSpec.parse({
    session_id: "s",
    intent: "explain",
    prompt: "fixture",
    cwd: f.root,
    model_hint: model,
    auth_preference: "subscription",
  });
  spec.credential_profile = profile;
  const started = vi.fn();
  spec.extra.reserveAccountCredit = vi.fn();
  spec.extra.markPhysicalDispatchStarted = started;
  const telemetry = createAttemptTelemetry("off", false);
  await admitRunCreditDispatch(
    {
      adapter: createClaudeAdapter(),
      knownModels: [],
      authRouteEstimate: "local_session",
      quotaAdmission: { profile, model, credit: plan },
      settings: null,
      billingVerificationForProfile: async () => "passed",
      readAccountCredits: read,
    },
    spec,
    plan,
    telemetry,
  );
  await f.recover();
  // The captured policy still covers B even if it becomes manual before the send.
  f.policy({ rotation_eligible: ["a"], accounts: { b: { role: "manual" } } });
  const send = spec.extra.beforeAccountCreditSend as (payer: string, model: string) => void;
  expect(() => send(plan.payerId, model)).toThrow(AccountCreditDispatchRefusal);
  expect(started).not.toHaveBeenCalled();
  expect(telemetry.creditAdmissions).toBeUndefined();
});

it("checks the bound registration across a rename and a replacement with the same id", async () => {
  const f = await fixture();
  const { ctx, read } = f.choice();
  const selected = (await resolveAccountForRun(ctx))!;
  f.change((cfg) => {
    cfg.credential_profiles[1]!.display_name = "Renamed";
  });
  expect(read(selected, model)).toBeDefined();
  f.change((cfg) => {
    cfg.credential_profiles[1]!.created_at = "2026-03-01T00:00:00Z";
  });
  f.state.now++;
  await f.registry.refresh(target("b"));
  expect(read(selected, model)).toBeUndefined();
  expect(await resolveAccountForRun(f.choice().ctx)).toMatchObject({ profile_id: "a" });
});

it("checks only an effective binding and respects a pin or an excluded login", async () => {
  const f = await fixture();
  await f.recover();
  const select = (ctx: AccountResolutionContext) =>
    expect(resolveAccountForRun(ctx)).resolves.toMatchObject({ profile_id: "a" });
  await select({ ...f.choice().ctx, boundProfileId: null });
  await select(f.choice(true).ctx);
  await select({
    ...f.choice().ctx,
    probe: async (row) => {
      if (row.profile_id === "b") throw new Error("unavailable");
      return ready(row);
    },
  });
  f.policy({ rotation_eligible: ["a"], accounts: { b: { role: "manual" } } });
  await select(f.choice().ctx);
  f.policy({ rotation_eligible: ["a"] });
  f.change((cfg) => {
    cfg.credential_profiles[1]!.enabled = false;
  });
  await select(f.choice().ctx);
});

it("keeps the preferred Claude binding through raw catalog and dispatch rechecks", async () => {
  const f = await fixture();
  const quota = () => f.registry;
  const readiness = new ModelLoginReadiness(f.accounts.credentials);
  const source = {
    adapter: createClaudeModelAdapter(),
    credentialHarness: "claude",
    label: "Claude",
  };
  const account = { mode: "auto", preferredProfileId: "b" } as const;
  try {
    const raw = createModelAccountAdmission({
      deps: { ...f.accounts, quota },
      capabilities: f.accounts.capabilities,
      config: f.config,
      registry: new Map(),
      readiness,
    });
    const read = modelCreditFor(f.grant, quota, f.config, null, f.accounts, model)!;
    const admitted = await raw.admitAccount(source, account, model, new AbortController().signal);
    const pick = {
      account,
      admitted: { ...admitted, probe: ready },
      model,
      requestKind: "text" as const,
      excluded: new Set<string>(),
      catalogRefusals: new Map(),
    };
    await expect(raw.pickAccount(pick)).rejects.toMatchObject({
      code: "subscription_window_exhausted",
    });
    // The next catalog pick can skip a binding already considered by this operation.
    pick.excluded.add("b");
    const { profile, onCredits } = await raw.pickAccount({ ...pick, creditAdmission: read });
    expect(onCredits).toBe(true);
    const judge = () => raw.judgeModel(source, admitted, model, undefined, profile, read);
    const planned = (await judge()).creditAdmission;
    expect(planned).toMatchObject({ profileId: "a" });
    const route = { source: "claude", credentialProfileId: "a", accountFingerprint: null, model };
    const gate = modelCreditGate({
      catalog: route,
      pickerPayer: planned?.payerId,
      credentialChanged: () => false,
      planned,
      judge,
      requestedModel: model,
      recheckFunding: () => read(profile, model),
    });
    expect(await gate(route)).toEqual(planned);
    await f.recover();
    expect((await judge()).refusal).toMatchObject({ code: "subscription_window_exhausted" });
    expect(read(profile, model)).toBeUndefined();
    await expect(gate(route)).rejects.toMatchObject({ code: "subscription_window_exhausted" });
  } finally {
    readiness.close();
    source.adapter.close?.();
  }
});
