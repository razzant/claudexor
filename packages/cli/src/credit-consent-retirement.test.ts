import { readFileSync, rmSync } from "node:fs";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { readAccountCreditGrants, updateAccountCreditGrants } from "@claudexor/config";
import { bindCredentialMutationWindow } from "@claudexor/core";
import { profileQuotaBlock } from "@claudexor/orchestrator";
import type { ControlSetupJob } from "@claudexor/schema";
import {
  accountCreditsControlServices,
  creditApprovalForClient,
  creditForProfile,
  currentCodexCreditPayer,
} from "./credit-admission.js";
import { setupLoginObserver } from "./credential-status-invalidation.js";
import { quotaControlServices } from "./quota-services.js";
import { mutationOpen, observedUpdate } from "./setup-credential-window.js";
import { resolveLoginProfileBinding } from "./setup-job-support.js";
import { setup } from "./test-support/credit-consent-fixture.js";
import { claudeCreditFixture } from "./test-support/claude-credit-fixture.js";

vi.mock("@claudexor/config", async (original) => {
  const actual = await original<typeof import("@claudexor/config")>();
  return {
    ...actual,
    readAccountCreditGrants: vi.fn(actual.readAccountCreditGrants),
    updateAccountCreditGrants: vi.fn(actual.updateAccountCreditGrants),
  };
});

function unnamedLogin(f: ReturnType<typeof setup>) {
  return loginWindow(f, "codex", null);
}

function loginWindow(
  f: Pick<ReturnType<typeof setup>, "registry" | "accounts" | "time">,
  harness: "codex" | "claude",
  profileId: string | null,
) {
  const at = new Date(f.time()).toISOString();
  const evidence = {
    executionId: "execution-fixture",
    commandDigest: "a".repeat(64),
    manifestDigest: "b".repeat(64),
    permitIssuedAt: at,
  };
  let current: ControlSetupJob = {
    jobId: `setup-${harness}`,
    harness,
    action: "login",
    transport: harness === "claude" ? "client_pty" : "daemon",
    profileId,
    state: "queued",
    phase: "preparing",
    command: null,
    guideUrl: null,
    message: "Synthetic login",
    createdAt: at,
    startedAt: null,
    finishedAt: null,
  };
  bindCredentialMutationWindow(mutationOpen({ some: (predicate) => predicate(current) }));
  const errors: string[] = [];
  const update = observedUpdate(
    {
      status: () => current,
      update: (_id, patch) => (current = { ...current, ...patch }),
    },
    {
      onCredentialStateMayHaveChanged: setupLoginObserver(
        { quota: f.registry, accounts: f.accounts },
        { invalidate() {} },
        (message) => errors.push(message),
      ),
    },
    (_id, message) => errors.push(message),
  );
  update(current.jobId, {
    state: "running",
    phase: "awaiting_user",
    startedAt: at,
    execution: {
      ...evidence,
      observedAt: at,
      processGroup: {
        schemaVersion: 1,
        pgid: 71,
        leader: {
          status: "known",
          pid: 71,
          platform: "linux",
          source: "procfs_stat",
          startToken: "fixture:71",
          processGroupId: 71,
        },
      },
    },
  });
  return () => {
    const finishedAt = new Date(f.time()).toISOString();
    expect(
      update(current.jobId, {
        state: "succeeded",
        phase: "completed",
        finishedAt,
        nativeCommand: { ...evidence, commandStarted: true, exitCode: 0, signal: null, finishedAt },
      }).profileId,
    ).toBe(profileId);
    expect(errors).toEqual([]);
  };
}

it("retires a managed Claude grant on verified client_pty login before the next poll", async () => {
  const f = claudeCreditFixture(["a"]);
  await f.registry.refresh();
  const on = await f.set();
  const login = () => loginWindow({ ...f, time: () => f.state.now }, "claude", "a");
  try {
    const closeB = login();
    expect(f.read(on)).toBeUndefined();
    f.writeLogin("a", "another-member");
    closeB();
    expect(readAccountCreditGrants().some((grant) => grant.enabled)).toBe(false);
    const closeA = login();
    f.writeLogin("a");
    closeA();
    f.state.now++;
    await f.registry.refresh();
    expect(await f.row()).toMatchObject({ enabled: false, payerId: on.payerId });
    expect(f.read(on)).toBeUndefined();
  } finally {
    bindCredentialMutationWindow(null);
  }
});

const RETIREMENT = "quota.codex.credit_retirement";

describe("retirement after a profile-less managed Codex re-login", () => {
  beforeEach(() => {
    vi.stubEnv("CLAUDEXOR_CODEX_NATIVE_HOME", undefined);
    return () => {
      bindCredentialMutationWindow(null);
      vi.unstubAllEnvs();
    };
  });

  it("retires both clients on the suffixed bootstrap row before B has a quota poll", async () => {
    const f = setup(undefined, { bootstrap: true });
    const other = "ouroboros-example";
    expect(f.profile.profile_id).toBe("codex-default-2");
    expect(resolveLoginProfileBinding("codex", "login", undefined)).toBeNull();
    await f.registry.refresh();
    await f.set(true);
    await f.services.updateAccountCredits(f.input(await f.row(other), true, other));
    const before = await f.row();
    const prior = readAccountCreditGrants();
    const config = readFileSync(f.configPath);
    const approval = creditApprovalForClient(f.registry, "claudexor");
    expect(creditForProfile(f.registry, approval, f.profile, null)).toBeDefined();

    const completeB = unnamedLogin(f);
    f.writeFixtureIdentity("other-account");
    expect(await f.row()).toMatchObject({ enabled: true, reason: "payer_unconfirmed" });
    completeB();
    // Both old revisions are retired at the verified close, not by a later poll.
    const retired = readAccountCreditGrants();
    const completeA = unnamedLogin(f);
    f.usePayer(f.writeFixtureIdentity());
    completeA();
    const next = f.buildRegistry();
    f.advance(1_000);
    await next.refresh();
    const service = accountCreditsControlServices(() => next);
    for (const grant of prior) {
      const retiredGrant = retired.find((row) => row.client === grant.client);
      expect(retiredGrant?.enabled).toBe(false);
      expect(retiredGrant?.revision).not.toBe(grant.revision);
      expect((await service.accountCredits({ client: grant.client })).accounts).toContainEqual(
        expect.objectContaining({ profileId: f.profile.profile_id, enabled: false }),
      );
    }
    expect(creditForProfile(next, approval, f.profile, null)).toBeUndefined();
    await expect(service.updateAccountCredits(f.input(before, true))).rejects.toMatchObject({
      status: 409,
    });
    expect(readFileSync(f.configPath)).toEqual(config);
  });

  it.each(["never enabled", "explicitly revoked"])(
    "rejects an old OFF edit after confirmed payer A to B to A without a balance (%s)",
    async (initial) => {
      const f = setup(undefined, { bootstrap: true });
      f.override({ credits: null });
      await f.registry.refresh();
      if (initial === "explicitly revoked") {
        await f.set(true);
        await f.set(false);
      }
      const old = await f.row();
      expect(old).toMatchObject({ enabled: false, payerId: expect.any(String) });
      expect(old.revision).toEqual(expect.any(String));
      expect(f.registry.readResources()[0]?.balances.value).toBeNull();

      const completeB = unnamedLogin(f);
      const payerB = f.writeFixtureIdentity("other-account");
      completeB();
      expect(currentCodexCreditPayer(f.profile.profile_id)).toBe(payerB);
      const completeA = unnamedLogin(f);
      f.usePayer(f.writeFixtureIdentity());
      completeA();
      expect(currentCodexCreditPayer(f.profile.profile_id)).toBe(old.payerId);
      const delayed = f.input(old, true);
      const changed = { status: 409, code: "credits_binding_changed" };
      await expect(f.services.updateAccountCredits(delayed)).rejects.toMatchObject(changed);

      f.advance(1_000);
      await f.registry.refresh(); // first poll since the two successful logins
      const current = await f.row();
      expect(current).toMatchObject({ enabled: false, payerId: old.payerId });
      expect(current.revision).not.toBe(old.revision);
      await expect(f.services.updateAccountCredits(delayed)).rejects.toMatchObject(changed);
      await f.services.updateAccountCredits(f.input(current, true));
      expect(await f.row()).toMatchObject({ enabled: true, eligible: false });
      const approval = creditApprovalForClient(f.registry, "claudexor");
      expect(approval?.revisions).toContain((await f.row()).revision);
      expect(creditForProfile(f.registry, approval, f.profile, null)).toBeUndefined();

      f.advance(1_000);
      f.override({}); // a newer confirmed positive poll restores paid coverage
      await f.registry.refresh();
      expect(creditForProfile(f.registry, approval, f.profile, null)).toMatchObject({
        payerId: old.payerId,
      });
    },
  );

  it("keeps the OFF revision through a same-payer login and poll without a balance", async () => {
    const f = setup(undefined, { bootstrap: true });
    f.override({ credits: null });
    await f.registry.refresh();
    const old = await f.row();
    expect(old.revision).toEqual(expect.any(String));
    const complete = unnamedLogin(f);
    f.writeFixtureIdentity();
    complete();
    f.advance(1_000);
    await f.registry.refresh();
    expect(await f.row()).toMatchObject({ payerId: old.payerId, revision: old.revision });
    await f.services.updateAccountCredits(f.input(old, true));
    expect(await f.row()).toMatchObject({ enabled: true, eligible: false });
  });

  it("retires old consent before restart even when the initial retirement journal append fails", async () => {
    const f = setup(undefined, { bootstrap: true });
    await f.registry.refresh();
    await f.set(true);
    const original = await f.row();
    const approval = creditApprovalForClient(f.registry, "claudexor");
    expect(creditForProfile(f.registry, approval, f.profile, null)).toBeDefined();

    const completeB = unnamedLogin(f);
    const payerB = f.writeFixtureIdentity("other-account");
    const append = f.journal.append;
    const intercept = vi.spyOn(f.journal, "append").mockImplementation((type, payload) => {
      if (type === RETIREMENT) throw new Error("Synthetic retirement journal failure");
      return append(type, payload);
    });
    try {
      completeB(); // Verified login, no B quota poll; the real grant store is writable.
      expect(intercept).toHaveBeenCalledWith(
        RETIREMENT,
        expect.objectContaining({ pending: expect.objectContaining({ payerId: payerB }) }),
      );
      expect(f.journal.records(0, [RETIREMENT])).toHaveLength(0);
    } finally {
      intercept.mockRestore();
    }

    const next = f.buildRegistry(); // Replays the journal, not the old process-local fence.
    const service = accountCreditsControlServices(() => next);
    f.usePayer(f.writeFixtureIdentity());
    f.advance(1_000);
    await next.refresh();
    expect(creditForProfile(next, approval, f.profile, null)).toBeUndefined();
    const off = (await service.accountCredits({ client: "claudexor" })).accounts.find(
      (row) => row.profileId === f.profile.profile_id,
    )!;
    expect(off).toMatchObject({ enabled: false, eligible: false, payerId: original.payerId });
    await expect(service.updateAccountCredits(f.input(original, true))).rejects.toMatchObject({
      status: 409,
    });
    const reenabled = (await service.updateAccountCredits(f.input(off, true))).accounts.find(
      (row) => row.profileId === f.profile.profile_id,
    )!;
    expect(reenabled).toMatchObject({ enabled: true, eligible: true });
    expect(reenabled.revision).not.toBe(original.revision);
    expect(creditForProfile(next, approval, f.profile, null)).toBeUndefined();
  });

  it("retires A on verified close even if its policy marker fails, then retries the marker", async () => {
    const f = setup(undefined, { bootstrap: true });
    await f.registry.refresh();
    await f.set(true);
    const approval = creditApprovalForClient(f.registry, "claudexor");
    expect(creditForProfile(f.registry, approval, f.profile, null)).toBeDefined();
    const closeB = unnamedLogin(f);
    f.advance(10);
    f.writeFixtureIdentity("payer-b");
    const append = f.journal.appendBatch;
    let failed = false;
    const intercept = vi.spyOn(f.journal, "appendBatch").mockImplementation((records) => {
      if (!failed && records.some(({ type }) => type === "quota.policy.poll")) {
        failed = true;
        throw new Error("Synthetic policy-marker failure");
      }
      return append(records);
    });
    try {
      closeB();
      expect(failed).toBe(true);
      expect(readAccountCreditGrants()[0]?.enabled).toBe(false);
      expect(f.log).toContainEqual(expect.stringMatching(/policy.*retry/i));
      expect(f.journal.records(0, ["quota.policy.poll"]).at(-1)?.payload).toMatchObject({
        target: { profile_id: f.profile.profile_id },
        observed_at: new Date(f.time()).toISOString(),
      });
    } finally {
      intercept.mockRestore();
    }
    const closeA = unnamedLogin(f);
    f.usePayer(f.writeFixtureIdentity());
    closeA();
    f.advance(1_000);
    const next = f.buildRegistry();
    await next.refresh();
    expect(creditForProfile(next, approval, f.profile, null)).toBeUndefined();
  });

  it.each(["an open login window", "an unreadable payer"])(
    "keeps the fresh 90 percent text denial through %s without blocking a sibling",
    async (fault) => {
      const f = setup(undefined, { bootstrap: true });
      const a = f.profile.profile_id;
      const sibling = "codex-default"; // The isolated named store, not the suffixed bootstrap row.
      f.override({ primary: { usedPercent: 90, resetsAt: Math.floor(f.time() / 1_000) + 3_600 } });
      await f.registry.refresh();
      const observed = f.registry.read().snapshots[0]!;
      f.registry.upsert({
        ...observed,
        subject: { ...observed.subject, subject_id: sibling },
        constraints: [{ ...observed.constraints[0]!, used_ratio: 0.25 }],
      });
      await f.set(true);
      const original = await f.row();
      const block = (profileId: string) =>
        profileQuotaBlock(
          f.registry.readAdmission().snapshots,
          "codex",
          profileId,
          "local_session",
          null,
          new Date(f.time()),
          "text",
        );
      const refusal = { constraint_id: "codex:ordinary_usage_denied", resets_at: null };
      expect(block(a)).toMatchObject(refusal);
      f.advance(1_000);
      const complete = fault === "an open login window" ? unnamedLogin(f) : undefined;
      if (!complete) rmSync(f.authFile);
      expect(currentCodexCreditPayer(a)).toBeNull();

      expect(block(a)).toMatchObject(refusal);
      expect(block(sibling)).toBeNull();
      const quota = await quotaControlServices(() => f.registry).quota();
      const target = quota.snapshots.find((row) => row.subject.subject_id === a);
      expect(target?.availability).toMatchObject({
        state: "exhausted",
        blocking_constraints: [refusal.constraint_id],
        resets_at: null,
      });
      expect(target?.constraints.find((window) => window.id === "codex:primary")?.used_ratio).toBe(
        0.9,
      );
      expect(target).not.toHaveProperty("includedUsageDenied");
      expect(
        quota.snapshots.find((row) => row.subject.subject_id === sibling)?.availability?.state,
      ).toBe("available");
      expect(await f.row()).toMatchObject({
        revision: original.revision,
        enabled: true,
        eligible: false,
        reason: "payer_unconfirmed",
      });
      await f.services.updateAccountCredits(f.input(original, false));
      complete?.();

      const payerB = f.writeFixtureIdentity("other-account");
      expect(currentCodexCreditPayer(a)).toBe(payerB);
      expect(block(a)).toBeNull(); // A known different payer does not inherit A's denial.
    },
  );

  it("same-payer verification keeps the revision and unknown identity remains revocable", async () => {
    const f = setup(undefined, { bootstrap: true });
    await f.registry.refresh();
    await f.set(true);
    const before = await f.row();
    const approval = creditApprovalForClient(f.registry, "claudexor");
    const completeSame = unnamedLogin(f);
    f.writeFixtureIdentity();
    completeSame();
    f.advance(1_000);
    await f.registry.refresh();
    expect(await f.row()).toMatchObject({
      enabled: true,
      revision: before.revision,
      eligible: true,
    });
    expect(creditForProfile(f.registry, approval, f.profile, null)).toBeDefined();

    const completeUnknown = unnamedLogin(f);
    rmSync(f.authFile);
    completeUnknown();
    expect(await f.row()).toMatchObject({
      enabled: true,
      revision: before.revision,
      eligible: false,
      reason: "payer_unconfirmed",
    });
    await f.services.updateAccountCredits(f.input(before, false));
    expect(await f.row()).toMatchObject({ enabled: false, payerId: null });
  });

  it("a missing default row does not retire an unrelated named grant", async () => {
    const f = setup();
    await f.registry.refresh();
    await f.set(true);
    const before = readAccountCreditGrants();
    const complete = unnamedLogin(f);
    f.writeFixtureIdentity("other-account");
    complete();
    expect(readAccountCreditGrants()).toEqual(before);
    expect(await f.row()).toMatchObject({ enabled: true, reason: "payer_unconfirmed" });
  });
});

it.each(["grant write", "grant read"] as const)(
  "recovers an unfinished %s after restart without restoring the previous payer's permission",
  async (failed) => {
    const f = setup();
    await f.registry.refresh();
    await f.set(true);
    const original = await f.row();
    const approvals = { client: "claudexor", revisions: [original.revision!] };
    expect(creditForProfile(f.registry, approvals, f.profile, null)).toBeDefined();
    const initial = readFileSync(f.grantsPath);

    f.usePayer(f.writeFixtureIdentity("other-account"));
    f.ordinaryUsage(true);
    f.override({ primary: { usedPercent: 80, resetsAt: Math.floor(f.time() / 1000) + 3600 } });
    f.advance(1_000);
    const deny = () => {
      throw new Error("Synthetic consent storage failure");
    };
    if (failed === "grant write") vi.mocked(updateAccountCreditGrants).mockImplementationOnce(deny);
    else vi.mocked(readAccountCreditGrants).mockImplementationOnce(deny);
    await f.registry.refresh();
    expect(f.log).toEqual([expect.stringContaining("credit admission is unavailable")]);
    expect(readFileSync(f.grantsPath)).toEqual(initial);
    expect(f.journal.records(0, [RETIREMENT])).toHaveLength(1);
    // A consent storage fault does not take away an ordinary viable subscription.
    expect(
      profileQuotaBlock(
        f.registry.readAdmission().snapshots,
        "codex",
        f.profile.profile_id,
        "local_session",
        null,
        new Date(f.time()),
        "text",
      ),
    ).toBeNull();
    expect(f.registry.read().snapshots[0]?.constraints[0]?.used_ratio).toBe(0.8);

    f.usePayer(f.writeFixtureIdentity());
    f.ordinaryUsage(false);
    f.override({});
    f.advance(1_000);
    const next = f.buildRegistry();
    const service = accountCreditsControlServices(() => next);
    expect(creditForProfile(next, approvals, f.profile, null)).toBeUndefined();
    await service.accountCredits({ client: "claudexor" });
    expect(f.journal.records(0, [RETIREMENT])).toHaveLength(1); // GET neither appends nor rewrites.
    expect(readFileSync(f.grantsPath)).toEqual(initial);
    await next.refresh();
    const off = (await service.accountCredits({ client: "claudexor" })).accounts[0]!;
    expect(off).toMatchObject({ enabled: false, eligible: false, payerId: original.payerId });
    expect(creditForProfile(next, approvals, f.profile, null)).toBeUndefined();
    await expect(service.updateAccountCredits(f.input(original, true))).rejects.toMatchObject({
      status: 409,
    });
    expect((await service.updateAccountCredits(f.input(off, true))).accounts[0]).toMatchObject({
      enabled: true,
      eligible: true,
    });
    expect(creditForProfile(next, approvals, f.profile, null)).toBeUndefined();
  },
);

it("does not mint a new grant before confirming a failed retirement clear, then preserves reauthorization", async () => {
  const f = setup();
  await f.registry.refresh();
  await f.set(true);
  const original = await f.row();
  const append = f.journal.append;
  const intercept = vi.spyOn(f.journal, "append").mockImplementation((type, payload) => {
    if (type === RETIREMENT && (payload as { pending: unknown }).pending === null)
      throw new Error("Synthetic retirement settlement failure");
    return append(type, payload);
  });
  f.usePayer(f.writeFixtureIdentity("other-account"));
  f.advance(1_000);
  await f.registry.refresh();
  expect(readAccountCreditGrants()[0]?.enabled).toBe(false);
  expect(await f.row()).toMatchObject({
    payerId: null,
    enabled: false,
    reason: "payer_unconfirmed",
  });
  expect(f.journal.records(0, [RETIREMENT])).toHaveLength(1);

  f.usePayer(f.writeFixtureIdentity());
  f.advance(1_000);
  const next = f.buildRegistry();
  const service = accountCreditsControlServices(() => next);
  await next.refresh();
  expect((await service.accountCredits({ client: "claudexor" })).accounts[0]).toMatchObject({
    payerId: null,
    enabled: false,
  });
  await expect(service.updateAccountCredits(f.input(original, true))).rejects.toMatchObject({
    status: 409,
  });

  intercept.mockRestore();
  f.advance(1_000);
  await next.refresh();
  const off = (await service.accountCredits({ client: "claudexor" })).accounts[0]!;
  const newlyEnabled = (await service.updateAccountCredits(f.input(off, true))).accounts[0]!;
  expect(newlyEnabled).toMatchObject({ enabled: true, eligible: true });
  expect(f.journal.records(0, [RETIREMENT])).toHaveLength(2);
  f.advance(1_000);
  const latest = f.buildRegistry();
  await latest.refresh();
  expect(f.journal.records(0, [RETIREMENT])).toHaveLength(2);
  expect(
    creditForProfile(
      latest,
      { client: "claudexor", revisions: [newlyEnabled.revision!] },
      f.profile,
      null,
    ),
  ).toBeDefined();
});
