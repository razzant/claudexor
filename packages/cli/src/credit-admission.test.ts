import { accessSync, writeFileSync } from "node:fs";
import type { spawn } from "node:child_process";
import { EventEmitter } from "node:events";
import { PassThrough, Writable } from "node:stream";
import { describe, expect, it, vi } from "vitest";
import { updateGlobalConfig } from "@claudexor/config";
import { DaemonControlApiServer, type DaemonControlApiOptions } from "@claudexor/control-api";
import { QuotaRegistry } from "@claudexor/daemon";
import {
  profileQuotaBlock,
  resolveAccountForRun,
  type AccountResolutionContext,
} from "@claudexor/orchestrator";
import {
  AccountCreditClient,
  ControlAccountCreditsResponse,
  GlobalConfig,
  HarnessRunSpec,
  type QuotaSnapshot,
} from "@claudexor/schema";
import { admitCodexPhysicalSend } from "../../harness-codex/src/processing-session.js";
import {
  armNativeQuotaAssertion,
  familyMemberBlock,
} from "../../orchestrator/src/family-account-admission.js";
import { removeProfileFromRegistry } from "./profile-registration.js";
import {
  accountCreditsControlServices,
  creditApprovalForClient,
  creditForProfile,
  creditReadmissionHarnesses,
  retireChangedCodexCreditGrants,
} from "./credit-admission.js";
import { bustLoginCredentialState } from "./credential-status-invalidation.js";
import { refreshCodexQuota } from "./codex-quota-source.js";
import { createModelAccountAdmission } from "./model-account-admission.js";
import { ModelLoginReadiness } from "./model-login-readiness.js";
import { quotaControlServices } from "./quota-services.js";
import { approval, claudeCreditFixture, patch } from "./test-support/claude-credit-fixture.js";
import { setup } from "./test-support/credit-consent-fixture.js";

function quotaRpc(result: unknown, beforeReply?: () => void): typeof spawn {
  return (() => {
    const stdout = new PassThrough();
    const stderr = new PassThrough();
    const child = new EventEmitter();
    const stdin = new Writable({
      write(chunk, _encoding, done) {
        const { id, method } = JSON.parse(String(chunk));
        if (id !== undefined)
          queueMicrotask(() => {
            const quota = method === "account/rateLimits/read";
            if (quota) beforeReply?.();
            stdout.write(
              JSON.stringify({
                id,
                result: quota ? result : {},
              }) + "\n",
            );
          });
        done();
      },
    });
    return Object.assign(child, {
      stdout,
      stderr,
      stdin,
      kill() {
        stdout.end();
        stderr.end();
        child.emit("exit", 0, null);
        return true;
      },
    });
  }) as unknown as typeof spawn;
}

function pollQuota(result: unknown, beforeReply?: () => void) {
  return refreshCodexQuota({
    bin: process.execPath,
    spawn: quotaRpc(result, beforeReply),
    cycle: { target: { harness: "codex", profile_id: "work" }, foreground: true },
  });
}

function legacyQuotaReply(usedPercent: number) {
  return {
    accountId: "example-account",
    rateLimits: { limitId: "codex", primary: { usedPercent, resetsAt: null } },
  };
}

describe("account credit consent", () => {
  it("checks a Claude login again before later launches only for a request that may spend there", async () => {
    // That check is a child process, and one that stays silent ends the run.
    expect(creditReadmissionHarnesses()).toEqual(["codex"]);
    const f = claudeCreditFixture(["a"]);
    await f.registry.refresh();
    const granted = approval(await f.set());
    expect(creditReadmissionHarnesses(granted)).toEqual(["codex", "claude"]);
    // A host that approves only Codex credits, another client, a permission taken back.
    expect(creditReadmissionHarnesses({ ...granted, revisions: ["codex-only"] })).toEqual([
      "codex",
    ]);
    expect(creditReadmissionHarnesses({ ...granted, client: "other" })).toEqual(["codex"]);
    await f.set(false);
    expect(creditReadmissionHarnesses(granted)).toEqual(["codex"]);
  });

  it("shows the Claude paid-policy veto before consent and still permits revocation", async () => {
    const f = claudeCreditFixture(["a"]);
    await f.registry.refresh();
    const grant = await f.set();
    f.change((config) => {
      config.routing.paid_fallback = "never";
    });
    const disabled = { eligible: false, reason: "paid_fallback_disabled" };
    expect(await f.row()).toMatchObject({ ...disabled, enabled: true });
    const off = (await f.services.updateAccountCredits(patch(grant, false))).accounts[0]!;
    expect(off).toMatchObject({ ...disabled, enabled: false });
    expect(await f.row()).toEqual(off);
    await expect(f.services.updateAccountCredits(patch(off, true))).rejects.toMatchObject({
      code: "credits_not_allowed",
    });
  });

  it("distinguishes remaining Claude quota from partial or undated spent polls", async () => {
    const f = claudeCreditFixture(["a"]);
    const usage = f.state.usage.get("a")!;
    usage.five_hour = { utilization: 10, resets_at: new Date(f.at + 60000).toISOString() };
    await f.registry.refresh();
    const enabled = await f.set();
    expect(await f.row()).toMatchObject({
      enabled: true,
      eligible: false,
      reason: "included_usage_remaining",
    });
    for (const window of [undefined, { utilization: 100 }]) {
      usage.five_hour = window;
      f.state.now++;
      await f.registry.refresh();
      expect(await f.row()).toMatchObject({
        enabled: true,
        eligible: false,
        reason: "included_usage_unconfirmed",
      });
      expect(f.read(enabled)).toBeUndefined();
    }
  });

  it("stamps only the exact unchanged managed payer across the app-server RPC", async () => {
    const f = setup();
    const codex = {
      limitId: "codex",
      primary: { usedPercent: 100, resetsAt: Math.floor(Date.now() / 1000) + 3600 },
      credits: { hasCredits: true, balance: "4.25", unlimited: false },
      individualLimit: { used: "7.75", limit: "100.00" },
      spendControlReached: true,
    };
    const wire = {
      accountId: "example-account",
      ordinaryUsageAllowed: false,
      rateLimits: codex,
      rateLimitsByLimitId: { codex },
      rateLimitResetCredits: { availableCount: 7, credits: null },
    };
    const stable = await pollQuota(wire);
    expect(stable.codexCreditPayers).toEqual([
      {
        profileId: "work",
        payerId: f.writeFixtureIdentity(),
        observedAt: stable.snapshots[0]?.observed_at,
        ordinaryUsageAllowed: false,
      },
    ]);
    expect(stable.resources?.[0]).toMatchObject({
      balances: { freshness: "fresh", value: [{ amount: "4.25" }] },
      spending: { freshness: "fresh", value: [{ used: "7.75" }] },
      resets: { freshness: "fresh", value: [{ available_count: 7 }] },
    });
    for (const unsafe of [
      { ...wire, accountId: "different-account" },
      { ...wire, ordinaryUsageAllowed: null }, // same workspace, principal not confirmed
      { ...wire, ordinaryUsageAllowed: "false" },
      { ...wire, accountId: null },
      { ...wire, rateLimitsByLimitId: { proxy: codex } },
    ]) {
      const result = await pollQuota(unsafe);
      expect(result.codexCreditPayers).toBeUndefined();
      expect(result.snapshots).toEqual([]);
      expect(result.absences?.[0]?.reason).toBe("refresh_failed");
      expect(result.resources?.[0]?.diagnostics?.value).toContainEqual({
        code: "ordinaryUsageAllowed",
        detail: "Included subscription usage permission not confirmed",
      });
      const unknown = {
        value: null,
        freshness: "unknown",
        observed_at: result.absences?.[0]?.observed_at,
        last_attempt_at: result.absences?.[0]?.observed_at,
        last_error: "payer_unconfirmed",
      };
      expect(result.resources?.[0]).toMatchObject({
        balances: unknown,
        spending: unknown,
        resets: unknown,
      });
      expect(result.resources?.[0]?.diagnostics?.value).not.toContainEqual(
        expect.objectContaining({ code: "spend_control_reached" }),
      );
    }
    const legacy = await pollQuota({ rateLimits: { ...codex, ordinaryUsageAllowed: false } });
    expect(legacy.codexCreditPayers).toBeUndefined();
    expect(legacy.snapshots[0]?.freshness).toBe("fresh");
    expect(legacy.snapshots[0]?.constraints[0]?.used_ratio).toBe(1);
    expect(legacy.resources?.[0]).toMatchObject({
      balances: { freshness: "fresh", value: [{ amount: "4.25" }] },
      spending: { freshness: "fresh", value: [{ used: "7.75" }] },
      resets: { value: null, observed_at: null, last_error: "not_reported" },
    });
    // Banner-era Codex had a nullable accountId but no ordinaryUsageAllowed.
    const { ordinaryUsageAllowed: _unsupported, ...bannerEra } = wire;
    for (const accountId of [null, wire.accountId, "different-account"]) {
      const read = await pollQuota({ ...bannerEra, accountId });
      expect(read.codexCreditPayers).toBeUndefined();
      expect(read.snapshots.map(({ freshness }) => freshness)).toEqual(
        accountId === wire.accountId ? ["fresh"] : [],
      );
      expect(read.resources?.[0]?.resets).toMatchObject(
        accountId === "different-account"
          ? { freshness: "unknown", value: null, last_error: "payer_unconfirmed" }
          : { freshness: "fresh", value: [{ available_count: 7 }] },
      );
    }
    const other = "different-account";
    f.writeFixtureIdentity(other);
    const next = await pollQuota({ ...wire, accountId: other, rateLimitResetCredits: null });
    expect(next.codexCreditPayers).toHaveLength(1);
    expect(next.resources?.[0]?.resets).toMatchObject({
      value: null,
      freshness: "unknown",
      observed_at: next.snapshots[0]?.observed_at,
      last_attempt_at: next.snapshots[0]?.observed_at,
      last_error: "not_reported_for_confirmed_payer",
    });
    f.writeFixtureIdentity();
    const changed = await pollQuota(wire, () => f.writeFixtureIdentity("different-account"));
    expect(changed.codexCreditPayers).toBeUndefined();
    expect(changed.snapshots).toEqual([]);
    expect(changed.resources?.[0]?.balances).toMatchObject({
      value: null,
      last_error: "payer_unconfirmed",
    });
  });

  it.each([
    [100, 1, "provider_window"],
    [90, 0.8, "owner_reserve"],
  ] as const)(
    "applies an unchanged legacy %i percent poll at reserve %f (%s)",
    async (used, threshold, basis) => {
      const f = setup();
      const target = { harness: "codex", profile_id: "work" };
      const poll = () => pollQuota(legacyQuotaReply(used));
      const registry = new QuotaRegistry(f.journal, [poll]);
      const quota = quotaControlServices(() => registry);
      const model = "gpt-6.3-astra";
      const context = (): AccountResolutionContext => ({
        harnessId: "codex",
        registry: [f.profile],
        policy: { limit_action: "rotate", rotation_eligible: [], headroom_threshold: threshold },
        snapshots: registry.readAdmission().snapshots,
        quota: { ...registry.read(), ...registry.readAdmission() },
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
        pinnedProfile: f.profile,
        boundProfileId: null,
        threadId: null,
        model,
        requestKind: "text",
        defaultRoute: "local_session",
        nativeCredentialsDisabled: false,
        authPreference: "subscription",
        notePoolApiKeyRoute: () => undefined,
        emit: () => {},
      });
      const spec = HarnessRunSpec.parse({
        session_id: "fixture",
        intent: "explain",
        prompt: "fixture",
        cwd: f.profile.isolation_locator,
        credential_profile: f.profile,
      });
      armNativeQuotaAssertion(
        spec,
        model,
        familyMemberBlock(
          () => registry.readAdmission().snapshots,
          "codex",
          "local_session",
          undefined,
          () => threshold,
        ),
      );
      const sendCheck = () =>
        admitCodexPhysicalSend({ spec, env: {}, managedSubscription: true }, model, false);
      expect(sendCheck).not.toThrow();
      await expect(resolveAccountForRun({ ...context(), pinnedProfile: null })).resolves.toEqual(
        f.profile,
      );

      const reply = await quota.refreshQuota({ target, view: "resources", model });
      expect(reply.snapshots[0]?.freshness, "legacy poll freshness").toBe("fresh");
      expect(reply.snapshots[0]).toMatchObject({
        freshness: "fresh",
        constraints: [{ used_ratio: used / 100, resets_at: null }],
      });
      expect(registry.codexCredits.read("work")).toBeUndefined();
      const refusal = {
        code: "subscription_window_exhausted",
        quotaRefusal: { basis, constraintId: "codex:primary", usedRatio: used / 100, threshold },
      };
      await expect(resolveAccountForRun(context())).rejects.toMatchObject(refusal);
      await expect(
        resolveAccountForRun({ ...context(), pinnedProfile: null }),
      ).rejects.toMatchObject({
        code: "credential_pool_exhausted",
      });
      expect(sendCheck).toThrow(expect.objectContaining({ ...refusal, accountScoped: true }));
      // Raw text's post-wait refusal reads the same live registry, independently
      // of the run pin/Auto and native quota assertion paths above.
      const policy = context().policy;
      const readiness = new ModelLoginReadiness(f.accounts.credentials);
      try {
        const raw = createModelAccountAdmission({
          deps: { ...f.accounts, quota: () => registry },
          capabilities: f.accounts.capabilities,
          config: () =>
            GlobalConfig.parse({
              credential_profiles: [f.profile],
              harnesses: { codex: { profile_policy: policy } },
            }),
          registry: new Map(),
          readiness,
        });
        await expect(
          raw.recheck(
            {
              sourceId: "codex",
              creditPool: new Set(),
              harnessId: "codex",
              policy,
              profiles: [f.profile],
              bound: null,
              probe: undefined,
              pinnedProfile: f.profile,
              signal: new AbortController().signal,
            },
            model,
            "text",
            "work",
          ),
        ).resolves.toMatchObject({ refusal });
      } finally {
        readiness.close();
      }
      // A saved reserve is an admission policy, not vendor exhaustion.
      const expected =
        used === 100
          ? { state: "exhausted", blocking_constraints: ["codex:primary"], resets_at: null }
          : { state: "available" };
      expect(reply.snapshots[0]?.availability).toMatchObject(expected);
      const views = [
        undefined,
        "resources",
        "constraint_freshness",
        "resources_freshness",
      ] as const;
      for (const view of views) {
        expect((await quota.quota({ view, model })).snapshots[0]?.availability).toMatchObject(
          expected,
        );
      }
      const image = await quota.quota({ requestKind: "image", model });
      expect(image.snapshots[0]?.availability?.state).toBe("available");
    },
  );

  it("keeps only a proven allowance across numeric legacy replies for the same user and workspace", async () => {
    const f = setup();
    const legacy = {
      ...legacyQuotaReply(70),
      rateLimitResetCredits: {
        availableCount: 1,
        credits: [
          {
            id: "gift",
            status: "available",
            resetType: "codexRateLimits",
            expiresAt: Math.floor(Date.now() / 1000) + 3600,
          },
        ],
      },
    };
    let reply: unknown = legacy;
    const registry = new QuotaRegistry(f.journal, [() => pollQuota(reply)]);
    await registry.refresh();
    expect(registry.readAccountPolicyFacts()).toEqual([]);
    reply = { ...legacy, ordinaryUsageAllowed: true };
    await registry.refresh();
    const [confirmed] = registry.readAccountPolicyFacts();
    expect(confirmed?.shared_key).toBeDefined();
    expect(confirmed?.bonus_expires_at).toBeDefined();
    expect(registry.codexCredits.read("work")).toBeDefined();
    for (const accountId of [legacy.accountId, undefined]) {
      reply = { ...legacy, accountId };
      await registry.refresh();
      for (const owner of [registry, f.buildRegistry()]) {
        expect(owner.readAccountPolicyFacts()).toEqual([
          { ...confirmed, bonus_expires_at: undefined },
        ]);
        expect(owner.codexCredits.read("work")).toBeUndefined();
        expect(JSON.stringify(owner.readResources())).not.toContain("codex_precheck_digest");
      }
    }
    f.writeFixtureIdentity(legacy.accountId, "another-user");
    await registry.refresh();
    expect(f.buildRegistry().readAccountPolicyFacts()).toEqual([]);
  });

  it("replaces a full legacy inventory without refreshing text usage from an image reading", async () => {
    const f = setup();
    let reply: unknown = legacyQuotaReply(100);
    const registry = new QuotaRegistry(f.journal, [() => pollQuota(reply)]);
    await registry.refresh();
    expect(registry.readAdmission().snapshots[0]?.constraints[0]?.used_ratio).toBe(1);
    const codex = { limitId: "codex", primary: { usedPercent: null, resetsAt: null } };
    reply = {
      accountId: "example-account",
      rateLimits: codex,
      rateLimitsByLimitId: {
        codex,
        image_gen: { limitId: "image_gen", primary: { usedPercent: 20, resetsAt: null } },
      },
    };
    await registry.refresh();
    expect(registry.readAdmission().snapshots).toMatchObject([
      {
        constraints: [
          { id: "codex:primary", used_ratio: null, applies_to_request_kinds: ["text"] },
          { id: "image_gen:primary", used_ratio: 0.2, applies_to_request_kinds: ["image"] },
        ],
      },
    ]);
    expect(registry.codexCredits.read("work")).toBeUndefined();
  });

  it.each([
    { label: "changed principal in the same workspace", during: "changed" },
    { label: "malformed local identity", during: "malformed" },
    { label: "different workspace", fields: { accountId: "other-workspace" } },
    { label: "malformed workspace", fields: { accountId: 42 } },
    { label: "null banner workspace", fields: { accountId: null } },
    { label: "pre-ID reply across a change", fields: { accountId: undefined }, during: "changed" },
    { label: "modern reply without attestation", fields: { ordinaryUsageAllowed: null } },
    { label: "no measured usage", fields: { rateLimits: null, rateLimitsByLimitId: {} } },
  ])("does not replace a prior full refusal: $label", async ({ during, fields }) => {
    const f = setup();
    let read = () => pollQuota(legacyQuotaReply(100));
    const registry = new QuotaRegistry(f.journal, [() => read()]);
    await registry.refresh();
    const prior = registry.readAdmission().snapshots;
    expect(prior[0]?.constraints[0]?.used_ratio).toBe(1);
    read = () =>
      pollQuota({ ...legacyQuotaReply(10), ...fields }, () => {
        if (during === "changed") f.writeFixtureIdentity("example-account", "different-person");
        if (during === "malformed") writeFileSync(f.authFile, "not valid JSON");
      });
    await registry.refresh();
    expect(registry.readAdmission().snapshots).toEqual(prior);
    expect(registry.codexCredits.read("work")).toBeUndefined();
  });

  it("uses separate consent, leaves quota spent, and never reads eligibility without approval", async () => {
    const f = setup();
    await f.registry.refresh();
    const entry = await f.row();
    expect(entry).toMatchObject({ enabled: false, eligible: false, reason: "consent_disabled" });
    expect(entry.payerId).toEqual(expect.any(String));
    expect(JSON.stringify(await f.read())).not.toContain("private-test");
    expect((await f.read()).accounts.map((r) => r.mode)).toEqual([
      "native_credits",
      "native_credits",
    ]);
    await f.set(true);
    const approval = creditApprovalForClient(f.registry, "claudexor")!;
    expect(creditApprovalForClient(f.registry, "ouroboros-test")).toBeUndefined();
    expect(await f.row("ouroboros-test")).toMatchObject({ enabled: false, eligible: false });
    expect(creditForProfile(f.registry, undefined, f.profile, null)).toBeUndefined();
    expect(
      creditForProfile(f.registry, { ...approval, client: "ouroboros-test" }, f.profile, null),
    ).toBeUndefined();
    expect(creditForProfile(f.registry, approval, f.profile, null)).toEqual({
      client: "claudexor",
      harnessId: "codex",
      profileId: "work",
      payerId: entry.payerId,
    });
    expect(await f.row()).toMatchObject({ enabled: true, eligible: true, reason: null });
    const quota = await quotaControlServices(() => f.registry).quota({ view: "resources" });
    expect(quota.snapshots[0]).toMatchObject({ availability: { state: "exhausted" } });
    expect(quota.snapshots[0]?.constraints[0]?.used_ratio).toBe(1);
    expect(JSON.stringify(quota)).not.toContain(entry.payerId!);
  });

  it("uses compare-and-set, rejecting stale enable after revoke and stale admissions after re-enable", async () => {
    const f = setup();
    await f.registry.refresh();
    const unconfigured = await f.row();
    const writes = await Promise.allSettled([
      f.services.updateAccountCredits(f.input(unconfigured, true)),
      f.services.updateAccountCredits(f.input(unconfigured, true)),
    ]);
    expect(writes.map((r) => r.status)).toEqual(["fulfilled", "rejected"]);
    const enabled = await f.row();
    const old = creditApprovalForClient(f.registry, "claudexor")!;
    await f.set(false);
    expect(await f.row()).toMatchObject({ enabled: false, eligible: false });
    expect((await f.row()).revision).not.toBe(enabled.revision);
    await expect(
      f.services.updateAccountCredits(f.input(unconfigured, true)),
    ).rejects.toMatchObject({ status: 409 });
    await f.set(true);
    expect(creditForProfile(f.registry, old, f.profile, null)).toBeUndefined();
    expect(
      creditForProfile(
        f.registry,
        creditApprovalForClient(f.registry, "claudexor"),
        f.profile,
        null,
      ),
    ).toBeDefined();
  });

  it("does not borrow old-payer facts after a user switch and retires old consent across restart", async () => {
    const f = setup();
    await f.registry.refresh();
    await f.set(true);
    const previous = await f.row();
    const approval = creditApprovalForClient(f.registry, "claudexor")!;
    f.usePayer(f.writeFixtureIdentity("example-account", "other-example-person"));
    expect(creditForProfile(f.registry, approval, f.profile, null)).toBeUndefined();
    expect(await f.row()).toMatchObject({
      ...previous,
      payerLabel: expect.stringContaining("Previous payer"),
      eligible: false,
      reason: "payer_unconfirmed",
    });
    await expect(f.services.updateAccountCredits(f.input(previous, true))).rejects.toMatchObject({
      status: 409,
    });
    f.advance(300);
    await f.registry.refresh();
    const response = await f.read();
    expect(response.accounts.filter((r) => r.profileId === "work")).toHaveLength(1);
    expect(await f.row()).toMatchObject({
      enabled: false,
      eligible: false,
      reason: "consent_disabled",
    });
    expect((await f.row()).payerId).not.toBe(previous.payerId);
    await expect(f.services.updateAccountCredits(f.input(previous, false))).rejects.toMatchObject({
      status: 409,
    });
    f.usePayer(f.writeFixtureIdentity());
    f.advance(300);
    const returned = f.buildRegistry();
    await returned.refresh();
    const restarted = accountCreditsControlServices(() => returned);
    const reverted = (await restarted.accountCredits({ client: "claudexor" })).accounts[0]!;
    expect(reverted).toMatchObject({ enabled: false, payerId: previous.payerId });
    await expect(restarted.updateAccountCredits(f.input(previous, true))).rejects.toMatchObject({
      status: 409,
    });
    expect(creditForProfile(returned, approval, f.profile, null)).toBeUndefined();
  });

  it("allows revoking a saved payer when current identity is unknown, without admitting the new payer", async () => {
    const f = setup();
    await f.registry.refresh();
    await f.set(true);
    const previous = await f.row();
    f.writeFixtureIdentity("example-account", "other-example-person");
    expect((await f.row()).reason).toBe("payer_unconfirmed");
    await f.services.updateAccountCredits(f.input(previous, false));
    expect(await f.row()).toMatchObject({ enabled: false, payerId: null });
  });

  it("fences stale OFF consent after A→B→A, preserves enabled permission on token refresh, and invalidates same-slot recreation", async () => {
    const f = setup();
    await f.registry.refresh();
    await f.set(true);
    const enabled = await f.row();
    f.writeFixtureIdentity(); // Same payer, rewritten credential bytes; matching poll replaces only evidence.
    f.advance(300);
    await f.registry.refresh();
    expect((await f.row()).revision).toBe(enabled.revision);
    await f.set(false);
    const old = await f.row();
    f.usePayer(f.writeFixtureIdentity("example-account", "other-example-person"));
    f.advance(300);
    await f.registry.refresh();
    f.usePayer(f.writeFixtureIdentity());
    f.advance(300);
    await f.registry.refresh();
    await expect(f.services.updateAccountCredits(f.input(old, true))).rejects.toMatchObject({
      status: 409,
    });
    const justBeforeRemoval = await f.row();
    f.registry.removeSubject("codex", "work");
    removeProfileFromRegistry("codex", "work");
    updateGlobalConfig((cfg) => ({
      ...cfg,
      credential_profiles: [...cfg.credential_profiles, f.profile],
    }));
    f.advance(300);
    await f.registry.refresh();
    await expect(
      f.services.updateAccountCredits(f.input(justBeforeRemoval, true)),
    ).rejects.toMatchObject({ status: 409 });
  });

  it("retires consent on a verified managed re-login, before any quota refresh", async () => {
    const f = setup();
    await f.registry.refresh();
    await f.set(true);
    const old = await f.row();
    f.usePayer(f.writeFixtureIdentity("example-account", "other-person"));
    bustLoginCredentialState(
      () => f.registry,
      f.accounts,
      { invalidate: () => {} },
      "codex",
      "work",
      false,
    );
    expect(await f.row()).toMatchObject({
      enabled: true,
      payerId: old.payerId,
      reason: "payer_unconfirmed",
    });
    bustLoginCredentialState(
      () => f.registry,
      f.accounts,
      { invalidate: () => {} },
      "codex",
      "work",
      true,
    );
    expect(await f.row()).toMatchObject({
      enabled: false,
      payerId: null,
      reason: "payer_unconfirmed",
    });
  });

  it("logs a failed binding retirement and keeps paid admission closed without affecting ordinary evidence", async () => {
    const fail = () => {
      throw new Error("synthetic config error");
    };
    let setupDone = false;
    const f = setup((profileId, payerId) =>
      setupDone ? fail() : retireChangedCodexCreditGrants(profileId, payerId),
    );
    await f.registry.refresh();
    await f.set(true);
    const old = creditApprovalForClient(f.registry, "claudexor");
    setupDone = true;
    f.usePayer(f.writeFixtureIdentity("example-account", "switch"));
    f.advance(300);
    await f.registry.refresh();
    expect(f.log[0]).toContain("credit admission is unavailable");
    expect(f.registry.read().snapshots[0]?.constraints[0]?.used_ratio).toBe(1);
    f.usePayer(f.writeFixtureIdentity());
    f.advance(300);
    await f.registry.refresh();
    expect(creditForProfile(f.registry, old, f.profile, null)).toBeUndefined();
  });

  it("checks a live typed credential refusal in the final credit predicate, independently of the UI", async () => {
    const f = setup();
    await f.registry.refresh();
    await f.set(true);
    const model = "gpt-6.3-astra";
    f.accounts.unusable.record({
      harness_id: "codex",
      profile_id: "work",
      model,
      credential_route: "vendor_native",
      code: "capability_refused",
      source: "attempt_stream",
      detail: "Synthetic refusal",
      observed_at: new Date(f.time() + 1000).toISOString(),
      expires_at: new Date(f.time() + 60000).toISOString(),
    });
    const approval = creditApprovalForClient(f.registry, "claudexor");
    expect(creditForProfile(f.registry, approval, f.profile, model)).toBeUndefined();
    expect(creditForProfile(f.registry, approval, f.profile, "other-model")).toBeDefined();
  });

  it("revokes while disabled and under paid_fallback=never; deleting a profile retires its grants", async () => {
    const f = setup();
    await f.registry.refresh();
    await f.set(true);
    const before = await f.row();
    updateGlobalConfig((config) => ({
      ...config,
      routing: { ...config.routing, paid_fallback: "never" },
      credential_profiles: config.credential_profiles.map((r) =>
        r.profile_id === "work" ? { ...r, enabled: false } : r,
      ),
    }));
    expect(await f.row()).toMatchObject({ enabled: true, reason: "profile_disabled" });
    expect(
      creditForProfile(
        f.registry,
        { client: "claudexor", revisions: [before.revision!] },
        f.profile,
        null,
      ),
    ).toBeUndefined();
    await expect(f.services.updateAccountCredits(f.input(before, true))).rejects.toMatchObject({
      status: 403,
    });
    await f.services.updateAccountCredits(f.input(before, false));
    expect((await f.row()).enabled).toBe(false);
    removeProfileFromRegistry("codex", "work");
    await expect(f.services.updateAccountCredits(f.input(before, true))).rejects.toMatchObject({
      status: 404,
    });
    expect(() => accessSync(f.authFile)).not.toThrow(); // registry transaction only, not vendor cleanup
    expect(creditApprovalForClient(f.registry, "claudexor")).toBeUndefined();
  });

  it.each([
    ["spend-control reached", { spendControlReached: true }, "provider_spending_blocked"],
    ["invalid spending control", { spendControlReached: "false" }, "provider_spending_blocked"],
    [
      "vendor credit refusal",
      { rateLimitReachedType: "workspace_member_credits_depleted" },
      "provider_spending_blocked",
    ],
    ["missing balance", { credits: { hasCredits: true, balance: null } }, "credits_unavailable"],
    [
      "malformed balance",
      { credits: { hasCredits: true, balance: "0x10" } },
      "credits_unavailable",
    ],
    [
      "negative balance",
      { credits: { hasCredits: true, balance: "-4.25" } },
      "credits_unavailable",
    ],
    [
      "no spent window",
      { primary: { usedPercent: 50, resetsAt: Math.floor(Date.now() / 1000) + 3600 } },
      "credits_unavailable",
    ],
  ])("does not admit credits: %s", async (_label, fixture, reason) => {
    const f = setup();
    f.override(fixture);
    await f.registry.refresh();
    await f.set(true);
    expect(await f.row()).toMatchObject({ eligible: false, reason });
    expect(
      creditForProfile(
        f.registry,
        creditApprovalForClient(f.registry, "claudexor"),
        f.profile,
        null,
      ),
    ).toBeUndefined();
  });

  it("preserves a newer applicable cooldown even with a positive balance", async () => {
    const f = setup();
    const model = "gpt-6.3-astra";
    await f.registry.refresh();
    await f.set(true);
    f.advance(3000);
    const prior = f.registry.readAdmission().snapshots[0]!;
    f.registry.upsert({
      ...prior,
      observed_at: new Date(f.time()).toISOString(),
      source: "codex_rollout",
      constraints: [
        {
          id: "cooldown",
          label: "Vendor refusal",
          used_ratio: null,
          window_seconds: null,
          resets_at: null,
          cooldown_until: new Date(f.time() + 600000).toISOString(),
          applies_to_models: [model],
        },
      ],
    } satisfies QuotaSnapshot);
    const approval = creditApprovalForClient(f.registry, "claudexor");
    expect(creditForProfile(f.registry, approval, f.profile, model)).toBeUndefined();
    expect(creditForProfile(f.registry, approval, f.profile, "other-model")).toBeDefined();
  });

  it("a shared login can veto credit coverage but cannot supply the paired poll", async () => {
    const f = setup();
    await f.registry.refresh();
    await f.set(true);
    const peer = {
      ...f.profile,
      profile_id: "other",
      isolation_locator: f.profile.isolation_locator + "-other",
    };
    updateGlobalConfig((config) =>
      GlobalConfig.parse({
        ...config,
        credential_profiles: [...config.credential_profiles, peer],
      }),
    );
    const approval = creditApprovalForClient(f.registry, "claudexor");
    const read = (model: string) => creditForProfile(f.registry, approval, f.profile, model);
    const own = f.registry.codexCredits.facts("work").snapshots[0]!;
    const subject = { ...own.subject, subject_id: "other" };
    f.registry.upsert({ ...own, subject });
    f.registry.upsert({
      ...own,
      subject,
      source: "codex_rollout",
      constraints: [
        {
          ...own.constraints[0]!,
          id: "cooldown",
          applies_to_models: ["limited"],
          used_ratio: null,
          cooldown_until: new Date(f.time() + 60_000).toISOString(),
        },
      ],
    });
    expect(read("limited")).toBeDefined();
    vi.spyOn(f.registry, "readAccountPolicyFacts").mockReturnValue(
      ["work", "other"].map((profile_id) => ({
        harness_id: "codex",
        profile_id,
        shared_key: "confirmed",
      })),
    );
    expect(read("limited")).toBeUndefined();
    expect(read("unrelated")?.profileId).toBe("work");
    expect(creditForProfile(f.registry, approval, peer, "unrelated")).toBeUndefined();
    // Both primary snapshots have the same timestamp. Only the peer's still shows 100%.
    f.registry.upsert({ ...own, constraints: [] });
    expect(read("unrelated")).toBeUndefined();
  });

  it("does not replace a dated text refusal with a shorter included-usage denial", async () => {
    const f = setup();
    await f.registry.refresh();
    const first = f.registry.read().snapshots[0]!;
    f.advance(1_000);
    const resetsAt = new Date(f.time() + 600_000).toISOString();
    f.registry.upsert({
      ...first,
      source: "codex_rollout",
      observed_at: new Date(f.time()).toISOString(),
      constraints: [
        {
          id: "cooldown",
          label: "Vendor refusal",
          used_ratio: null,
          window_seconds: null,
          resets_at: null,
          cooldown_until: resetsAt,
          applies_to_request_kinds: ["text"],
        },
      ],
    });
    f.advance(1_000);
    f.override({ primary: { usedPercent: 90, resetsAt: Math.floor(f.time() / 1000) + 3600 } });
    await f.registry.refresh();
    f.advance(301_000); // The 90%+false poll has aged out, the dated refusal has not.
    const block = (registry: QuotaRegistry) =>
      profileQuotaBlock(
        registry.readAdmission().snapshots,
        "codex",
        "work",
        "local_session",
        null,
        new Date(f.time()),
        "text",
      );
    const expected = { kind: "cooldown", constraint_id: "cooldown", resets_at: resetsAt };
    expect(block(f.registry)).toMatchObject(expected);
    expect(block(new QuotaRegistry(f.journal, [], () => new Date(f.time())))).toMatchObject(
      expected,
    );
    f.ordinaryUsage(true);
    await f.registry.refresh();
    expect(block(f.registry)).toBeNull();
  });

  it("will not reuse an unstamped/replayed poll or stale balances", async () => {
    const f = setup();
    await f.registry.refresh();
    await f.set(true);
    const approval = creditApprovalForClient(f.registry, "claudexor");
    const restart = new QuotaRegistry(f.journal, [], () => new Date(f.time()));
    expect(creditForProfile(restart, approval, f.profile, null)).toBeUndefined();
    f.advance(301000);
    expect(creditForProfile(f.registry, approval, f.profile, null)).toBeUndefined();
    f.omitStamp();
    await f.registry.refresh();
    expect(creditForProfile(f.registry, approval, f.profile, null)).toBeUndefined();
    expect((await f.row()).reason).toBe("payer_unconfirmed");
  });

  it("honors an owner reserve even with an enabled grant and a positive credit balance", async () => {
    const f = setup();
    await f.registry.refresh();
    await f.set(true);
    const approval = creditApprovalForClient(f.registry, "claudexor");
    const config = GlobalConfig.parse({
      harnesses: { codex: { profile_policy: { headroom_threshold: 0.95 } } },
    });
    expect(creditForProfile(f.registry, approval, f.profile, null, config)).toBeUndefined();
  });

  it("keeps the credits of an account with a weekly reserve, and of no other, unspent", async () => {
    const f = setup();
    await f.registry.refresh();
    await f.set(true);
    const approval = creditApprovalForClient(f.registry, "claudexor");
    const spendable = () => creditForProfile(f.registry, approval, f.profile, null) !== undefined;
    const reserveOn = (id: string) => {
      const isolation_locator = `${f.profile.isolation_locator}-other`;
      const other = { ...f.profile, profile_id: "other", isolation_locator };
      updateGlobalConfig((config) =>
        GlobalConfig.parse({
          ...config,
          credential_profiles: [...config.credential_profiles, other].filter(
            (row, at, all) => all.findIndex((r) => r.profile_id === row.profile_id) === at,
          ),
          harnesses: {
            codex: { profile_policy: { accounts: { [id]: { weekly_keep_percent: 20 } } } },
          },
        }),
      );
    };
    expect(spendable()).toBe(true);
    reserveOn("other");
    expect(spendable()).toBe(true);
    // The provider proved that both names spend one allowance: its strictest rule holds.
    const facts = vi.spyOn(f.registry, "readAccountPolicyFacts").mockReturnValue(
      ["work", "other"].map((profile_id) => ({
        harness_id: "codex",
        profile_id,
        shared_key: "one-workspace",
      })),
    );
    expect(spendable()).toBe(false);
    updateGlobalConfig((config) => ({
      ...config,
      credential_profiles: config.credential_profiles.map((row) =>
        row.profile_id === "other" ? { ...row, enabled: false } : row,
      ),
    }));
    expect(spendable()).toBe(false);
    expect(await f.row()).toMatchObject({ enabled: true, reason: "owner_reserve" });
    facts.mockRestore();
    expect(spendable()).toBe(true);
    reserveOn("work");
    expect(spendable()).toBe(false);
    // The grant itself stays: only the saved reserve stops it, and Accounts says so.
    expect(await f.row()).toMatchObject({ enabled: true, reason: "owner_reserve" });
  });

  it("dispatches and advertises the real authenticated GET/PATCH routes and rejects malformed inputs", async () => {
    const f = setup();
    await f.registry.refresh();
    const token = "fixture-token";
    const server = new DaemonControlApiServer({
      token,
      daemon: {} as DaemonControlApiOptions["daemon"],
      services: f.services,
    });
    const { host, port } = await server.start();
    const base = `http://${host}:${port}/v2`;
    const request = (path: string, opts?: RequestInit) =>
      fetch(base + path, {
        ...opts,
        headers: {
          "X-Claudexor-Protocol-Major": "3",
          Authorization: `Bearer ${token}`,
          "Content-Type": "application/json",
        },
      });
    try {
      const catalog = await request("/operations");
      expect(catalog.status).toBe(200);
      expect(await catalog.json()).toMatchObject({
        operations: expect.arrayContaining([
          expect.objectContaining({
            id: "get:account-credits",
            method: "GET",
            path: "/v2/account-credits",
            parameters: expect.arrayContaining([
              expect.objectContaining({ name: "client", required: true }),
              expect.objectContaining({ name: "model", required: false }),
            ]),
          }),
          expect.objectContaining({
            id: "patch:account-credits",
            method: "PATCH",
            path: "/v2/account-credits",
            requestSchema: "ControlAccountCreditsUpdateRequest",
          }),
        ]),
      });
      const path = "/account-credits";
      expect(
        (
          await fetch(base + path + "?client=claudexor", {
            headers: { "X-Claudexor-Protocol-Major": "3" },
          })
        ).status,
      ).toBe(401);
      for (const query of [
        "",
        "?client=Malformed",
        "?client=claudexor&client=other",
        "?client=claudexor&project=wrong",
      ])
        expect((await request(path + query)).status).toBe(400);
      const read = await request(path + "?client=claudexor&model=gpt-6.3-astra");
      expect(read.status).toBe(200);
      const { client, accounts } = ControlAccountCreditsResponse.parse(await read.json());
      expect(AccountCreditClient.parse(client)).toBe("claudexor");
      const row = accounts.find((p) => p.profileId === "work")!;
      const patch = (body: unknown) =>
        request(path, { method: "PATCH", body: JSON.stringify(body) });
      expect((await patch({ ...f.input(row, true), projectId: "wrong" })).status).toBe(400);
      const update = await patch(f.input(row, true));
      expect(update.status).toBe(200);
      expect(ControlAccountCreditsResponse.parse(await update.json()).accounts[0]).toMatchObject({
        eligible: true,
        enabled: true,
      });
      expect((await patch(f.input(row, true))).status).toBe(409);
      const provider = accounts.find((p) => p.harnessId === "claude")!;
      expect(
        (await patch({ ...f.input(provider, true), payerId: "fictional", revision: "fictional" }))
          .status,
      ).toBe(409);
    } finally {
      await server.stop();
    }
  });
});
