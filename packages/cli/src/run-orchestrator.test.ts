import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { DurableJournal } from "../../daemon/src/store/test-support/fixtures/legacy/journal/index.js";
import { QuotaRegistry, createAccountEvidence } from "@claudexor/daemon";
import { updateGlobalConfig } from "@claudexor/config";
import { Orchestrator } from "@claudexor/orchestrator";
import {
  bindCredentialMutationWindow,
  type CredentialExecutionObserverFactory,
  type CredentialExecutionSubject,
} from "@claudexor/core";
import { GlobalConfig, type CredentialProfile, type HarnessEvent } from "@claudexor/schema";
import { createDaemonAgentRunner } from "./daemon-agent-runner.js";
import { setup } from "./test-support/credit-consent-fixture.js";
import { bustLoginCredentialState } from "./credential-status-invalidation.js";
import { buildRunOrchestrator } from "./run-orchestrator.js";

// The store graph's evidence, injected like the daemon does.
const accounts = createAccountEvidence();
const credentialUnusableLedger = accounts.unusable;

it("uses the thread pin for a manual credit account, but never its binding after an explicit null", async () => {
  const f = setup();
  await f.registry.refresh();
  await f.set(true);
  const { revision, payerId } = await f.row();
  const { config } = updateGlobalConfig((cfg) =>
    GlobalConfig.parse({
      ...cfg,
      harnesses: { codex: { profile_policy: { accounts: { work: { role: "manual" } } } } },
    }),
  );
  const threadId = "th-credits";
  const runner = createDaemonAgentRunner({
    accounts: f.accounts,
    quotaStore: () => f.registry,
    threads: {
      getThread: () => ({
        id: threadId,
        workspace: { mode: "in_place" },
        credential_profile_id: "work",
      }),
      assertKnownIds: () => ({ threadId }),
      turnsFor: () => [],
      laneCheckpointsForThread: () => [],
      resumeMap: () => ({}),
      resumeMapAuto: () => ({}),
      accountBindings: () => ({ codex: "work" }),
    } as never,
    commands: { getByRunId: () => undefined, select: () => [] },
    interactions: {} as never,
    liveInputs: {} as never,
    resources: () => ({ resolve: () => [] }) as never,
    bus: {} as never,
    delegationBudgetAuthority: {} as never,
  });
  const calls: unknown[] = [];
  const facts = vi.spyOn(f.registry, "readAccountPolicyFacts");
  const run = vi.spyOn(Orchestrator.prototype, "run").mockImplementation(async function (
    this: Orchestrator,
    input,
  ) {
    const deps = this["deps"];
    facts.mockClear();
    deps.quotaSnapshots?.();
    deps.accountFacts?.();
    expect(facts).toHaveBeenCalledTimes(1);
    calls.push({
      pin: input.credentialProfileId,
      credit: deps.accountCredits?.(f.profile, null, config),
    });
    expect(facts).toHaveBeenCalledTimes(2); // One more for this new credit decision.
    return {} as never;
  });
  try {
    for (const controls of [{}, { credentialProfileId: null }, { credentialProfileId: "work" }])
      await runner(
        {
          mode: "ask",
          scope: { kind: "none" },
          prompt: "fixture",
          threadId,
          harnesses: ["codex"],
          creditApproval: { client: "claudexor", revisions: [revision] },
          ...controls,
        },
        { jobId: "job", signal: new AbortController().signal, onRunStart: () => {} },
      );
    const pinned = { pin: "work", credit: expect.objectContaining({ profileId: "work", payerId }) };
    expect(calls).toEqual([pinned, { pin: null, credit: undefined }, pinned]);
  } finally {
    run.mockRestore();
    facts.mockRestore();
  }
});

const cleanup: Array<() => void> = [];
afterEach(() => {
  bindCredentialMutationWindow(null);
  for (const close of cleanup.splice(0).reverse()) close();
  credentialUnusableLedger.noteCredentialChange();
}, 0); // synchronous cleanup: no deadline (#376, see vitest.setup.ts)

function fixture(registeredProfiles?: () => readonly CredentialProfile[]) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "cx-intake-")));
  const journal = new DurableJournal({ rootDir: root, partition: "global" });
  const quota = new QuotaRegistry(journal);
  cleanup.push(() => {
    journal.close();
    rmSync(root, { recursive: true, force: true });
  });
  const orchestrator = buildRunOrchestrator({
    accounts,
    p: {} as Parameters<typeof buildRunOrchestrator>[0]["p"],
    delegationBudgetAuthority: undefined,
    quotaStore: () => quota,
    ...(registeredProfiles ? { registeredProfiles } : {}),
  });
  const factory = (
    orchestrator as unknown as {
      deps: { credentialObserverFactory: CredentialExecutionObserverFactory };
    }
  ).deps.credentialObserverFactory;
  return { quota, factory };
}

const cooldown = (route: "vendor_native" | "managed_api_key"): HarnessEvent => ({
  type: "status",
  session_id: "fixture",
  ts: new Date().toISOString(),
  credential_route: route,
  rate_limit: { resets_at: new Date(Date.now() + 60_000).toISOString(), retry_delay_ms: null },
});

describe("daemon native account observation composition", () => {
  it("retains default/API cooldowns and named windows without a synthetic null-profile stamp", () => {
    const { quota, factory } = fixture();
    for (const profileId of [null, "work"]) {
      const observer = factory({
        harnessId: "claude",
        profileId,
        route: "managed_api_key",
        requestedModel: null,
      });
      observer.observe(cooldown("managed_api_key"));
      observer.finish();
    }
    expect(quota.read().snapshots.map((row) => row.subject)).toEqual([
      {
        harness: "claude",
        credential_route: "managed_api_key",
        subject_id: null,
        plan_label: null,
      },
      {
        harness: "claude",
        credential_route: "managed_api_key",
        subject_id: "work",
        plan_label: null,
      },
    ]);
  });

  it.each(["model-a", null])(
    "keeps running-session quota across a credential change and rejects stale authentication proof (model %s)",
    (requestedModel) => {
      const registered = vi.fn(unreadable);
      const { quota, factory } = fixture(registered);
      const subject: CredentialExecutionSubject =
        requestedModel === null
          ? dispatched(null)
          : { harnessId: "cursor", profileId: "work", route: "vendor_native", requestedModel };
      for (const stale of [true, false]) {
        const observer = factory(subject);
        const success = factory({ ...subject, profileId: "spare", registration: undefined });
        if (stale)
          credentialUnusableLedger.noteCredentialChange(
            requestedModel === null ? null : { harnessId: "codex", profileId: "unrelated" },
          );
        if (stale) observer.observe(cooldown("vendor_native"));
        observer.observe({
          ...cooldown("vendor_native"),
          rate_limit: undefined,
          status: { kind: "api_retry", error_category: "authentication_failed" },
        });
        observer.observe({
          type: "completed",
          session_id: "fixture",
          ts: new Date().toISOString(),
          payload: { exit_code: 1 },
        });
        observer.finish();
        success.observe({
          type: "usage",
          session_id: "served",
          ts: new Date().toISOString(),
          usage: { input_tokens: 1, output_tokens: 1 },
        });
        success.finish();

        expect(credentialUnusableLedger.live()).toMatchObject(
          stale
            ? []
            : [
                {
                  harness_id: "cursor",
                  profile_id: "work",
                  model: null,
                  code: "auth_revoked",
                  source: "attempt_stream",
                },
              ],
        );
        expect(credentialUnusableLedger.honored()).toMatchObject(
          stale
            ? []
            : [
                {
                  harness_id: "cursor",
                  profile_id: "spare",
                  model: null,
                  credential_route: "vendor_native",
                },
              ],
        );
      }
      expect(quota.read().snapshots).toMatchObject([
        { subject: { harness: "cursor", subject_id: "work", credential_route: "vendor_native" } },
      ]);
      expect(held(quota)).toEqual(["Cooldown"]);
      expect(registered).not.toHaveBeenCalled();
    },
  );

  it("rejects foreign event identity while preserving the bound profile", () => {
    const { quota, factory } = fixture();
    const observer = factory({
      harnessId: "claude",
      profileId: "work",
      route: "vendor_native",
      requestedModel: null,
    });
    observer.observe({ ...cooldown("vendor_native"), credential_profile_id: "other" });
    observer.observe(cooldown("managed_api_key"));
    expect(quota.read().snapshots).toEqual([]);
    observer.observe(cooldown("vendor_native"));
    expect(quota.read().snapshots).toMatchObject([
      { subject: { subject_id: "work", credential_route: "vendor_native" } },
    ]);
  });
});

// #318: a typed Cursor invoice after the try's credential generation moved.
// Synthetic rows only; the registry read is injected.
const STAMP = "2026-11-01T00:00:00.000Z";
const row: CredentialProfile = {
  profile_id: "work",
  harness_id: "cursor",
  display_name: "work",
  credential_kind: "config_dir_login",
  isolation_locator: "/fixture/profiles/cursor-work",
  secret_ref: null,
  enabled: true,
  created_at: STAMP,
};
const dispatched = (created_at: string | null = STAMP): CredentialExecutionSubject => ({
  harnessId: "cursor",
  profileId: "work",
  route: "vendor_native",
  requestedModel: null,
  registration: {
    credential_kind: "config_dir_login",
    secret_ref: null,
    isolation_locator: row.isolation_locator,
    created_at,
  },
});
const invoice = (): HarnessEvent =>
  ({
    type: "error",
    session_id: "fixture",
    ts: new Date().toISOString(),
    error: "ActionRequiredError: You have an unpaid invoice.",
    credential_route: "vendor_native",
    rate_limit: { resets_at: null, retry_delay_ms: null, reopening: "unknown" },
    status: { kind: "api_retry", error_category: "billing_error" },
    payload: { cursor_billing_refusal: true },
  }) as HarnessEvent;
const held = (quota: QuotaRegistry) =>
  quota
    .read()
    .snapshots.flatMap((snapshot) => snapshot.constraints)
    .map((constraint) => constraint.label);

const HOLD = "Profile recheck (prior Cursor invoice refusal)";
const unreadable = (): readonly CredentialProfile[] => {
  throw new Error("config unreadable");
};

describe("a late Cursor invoice and the dispatched registration (#318)", () => {
  it("holds the profile while the registration is unchanged (label and Enabled excluded)", () => {
    const { quota, factory } = fixture(() => [{ ...row, display_name: "renamed", enabled: false }]);
    const observer = factory(dispatched());
    credentialUnusableLedger.noteCredentialChange();
    observer.observe(invoice());
    expect(held(quota)).toEqual([HOLD]);
  });

  it.each<[string, () => readonly CredentialProfile[], string | null]>([
    ["was removed", () => [], STAMP],
    [
      "was re-created under the same id",
      () => [{ ...row, created_at: "2026-11-02T00:00:00.000Z" }],
      STAMP,
    ],
    ["now points at another locator", () => [{ ...row, isolation_locator: "/fixture/b" }], STAMP],
    ["carries no creation stamp", () => [{ ...row, created_at: null }], null],
    ["cannot be read", unreadable, STAMP],
  ])("records no hold when the registration %s", (_label, registered, created) => {
    const { quota, factory } = fixture(registered);
    const observer = factory(dispatched(created));
    credentialUnusableLedger.noteCredentialChange();
    observer.observe(invoice());
    expect(held(quota)).toEqual([]);
  });

  it("a current generation records the hold without reading the registry", () => {
    for (const created of [null, STAMP]) {
      const registered = vi.fn(unreadable);
      const { quota, factory } = fixture(registered);
      factory(dispatched(created)).observe(invoice());
      expect(held(quota)).toEqual([HOLD]);
      expect(registered).not.toHaveBeenCalled();
    }
  });
});

describe("late AGY reactive quota and the dispatched registration (#819)", () => {
  const agyRow: CredentialProfile = {
    profile_id: "acct-a",
    harness_id: "agy",
    display_name: "acct-a",
    credential_kind: "config_dir_login",
    isolation_locator: "/fixture/profiles/agy-acct-a",
    secret_ref: null,
    enabled: true,
    created_at: STAMP,
  };
  const agyDispatched = (created_at: string | null = STAMP): CredentialExecutionSubject => ({
    harnessId: "agy",
    profileId: "acct-a",
    route: "vendor_native",
    requestedModel: "claude-opus-5-5-high",
    registration: {
      credential_kind: "config_dir_login",
      secret_ref: null,
      isolation_locator: agyRow.isolation_locator,
      created_at,
    },
  });
  const agyQuota429 = (): HarnessEvent => ({
    type: "error",
    session_id: "fixture-agy",
    ts: new Date().toISOString(),
    error: "Third-party quota reached. Resets in 3h32m4s.",
    credential_route: "vendor_native",
    rate_limit: {
      applies_to_models: ["claude-opus-4-6-thinking"],
      applies_to_model_prefixes: ["claude-", "gpt-"],
      resets_at: new Date(Date.now() + 3 * 3600_000).toISOString(),
      retry_delay_ms: 3 * 3600_000,
    },
  });

  it("ingests AGY reactive 429 on current generation without reading registry, and across binding-preserving edits while registration is unchanged", () => {
    for (const created of [null, STAMP]) {
      const registered = vi.fn(unreadable);
      const { quota, factory } = fixture(registered);
      factory(agyDispatched(created)).observe(agyQuota429());
      expect(quota.read().snapshots).toMatchObject([
        { subject: { harness: "agy", subject_id: "acct-a" }, source: "agy_rate_limit" },
      ]);
      expect(registered).not.toHaveBeenCalled();
    }

    const { quota: q2, factory: f2 } = fixture(() => [
      { ...agyRow, display_name: "renamed", enabled: false },
    ]);
    const obs2 = f2(agyDispatched());
    // Enabled toggle / metadata edit keeps the credential binding (`keepsBinding: true`).
    credentialUnusableLedger.clearSubject("agy", "acct-a", true);
    obs2.observe(agyQuota429());
    expect(q2.read().snapshots).toMatchObject([
      { subject: { harness: "agy", subject_id: "acct-a" }, source: "agy_rate_limit" },
    ]);
  });

  it("drops a late AGY 429 after login or binding invalidation even when the profile registration row is unchanged", () => {
    // Re-authenticating a different vendor account into the same profile slot keeps
    // created_at / isolation_locator intact while firing noteCredentialChange().
    const { quota: afterLogin, factory: loginFactory } = fixture(() => [agyRow]);
    const loginObserver = loginFactory(agyDispatched());
    credentialUnusableLedger.noteCredentialChange();
    loginObserver.observe(agyQuota429());
    expect(afterLogin.read().snapshots).toEqual([]);

    // A binding-invalidating subject mutation (`keepsBinding: false`) also drops it.
    const { quota: afterBindingReset, factory: resetFactory } = fixture(() => [agyRow]);
    const resetObserver = resetFactory(agyDispatched());
    credentialUnusableLedger.clearSubject("agy", "acct-a", false);
    resetObserver.observe(agyQuota429());
    expect(afterBindingReset.read().snapshots).toEqual([]);
  });

  it.each<[string, () => readonly CredentialProfile[], string | null]>([
    ["was deleted", () => [], STAMP],
    [
      "was deleted and re-registered under the same profile_id",
      () => [{ ...agyRow, created_at: "2026-11-02T00:00:00.000Z" }],
      STAMP,
    ],
    [
      "now points at a different locator",
      () => [{ ...agyRow, isolation_locator: "/fixture/other" }],
      STAMP,
    ],
    ["has no creation stamp", () => [{ ...agyRow, created_at: null }], null],
    ["cannot be read", unreadable, STAMP],
  ])(
    "drops a late AGY 429 after a binding-preserving edit when the registration %s",
    (_label, registered, created) => {
      const { quota, factory } = fixture(registered);
      const observer = factory(agyDispatched(created));
      credentialUnusableLedger.clearSubject("agy", "acct-a", true);
      observer.observe(agyQuota429());
      expect(quota.read().snapshots).toEqual([]);
    },
  );

  it.each<[string, string, string | null, NodeJS.Platform, boolean]>([
    ["unrelated codex login", "codex", "cx-1", "darwin", true],
    ["sibling AGY profile login on darwin", "agy", "acct-b", "darwin", true],
    ["same-profile AGY login", "agy", "acct-a", "darwin", false],
    ["unscoped AGY login", "agy", null, "darwin", false],
    ["sibling AGY login on win32 os_user store", "agy", "acct-b", "win32", false],
  ])(
    "scopes late AGY 429 and continuation eligibility across %s",
    (_label, loginHarness, loginProfile, platform, expectedRetained) => {
      const { quota, factory } = fixture(() => [agyRow]);
      const observer = factory(agyDispatched());
      expect(observer.bindingCurrent?.()).toBe(true);
      const readiness = { invalidate: vi.fn() };
      bustLoginCredentialState(
        () => quota,
        accounts,
        readiness,
        loginHarness,
        loginProfile,
        false,
        platform,
      );
      expect(observer.bindingCurrent?.()).toBe(expectedRetained);
      observer.observe(agyQuota429());
      expect(quota.read().snapshots).toMatchObject(
        expectedRetained
          ? [{ subject: { harness: "agy", subject_id: "acct-a" }, source: "agy_rate_limit" }]
          : [],
      );
    },
  );

  it("skips mutation-window/bindingGeneration checks on message deltas and non-AGY observer creation", () => {
    const windowChecks = vi.fn(() => false);
    bindCredentialMutationWindow(windowChecks);
    const { factory } = fixture(() => [agyRow]);
    const agyObs = factory(agyDispatched());
    const codexObs = factory({
      harnessId: "codex",
      profileId: "cx-1",
      route: "vendor_native",
      requestedModel: null,
    });
    expect(codexObs.bindingCurrent).toBeUndefined();
    // Both bind once. Only AGY consults the profile's continuation fence.
    expect(windowChecks).toHaveBeenCalledTimes(3);
    expect(windowChecks.mock.calls).toEqual(
      expect.arrayContaining([
        ["agy", undefined],
        ["agy", "acct-a"],
        ["codex", undefined],
      ]),
    );
    windowChecks.mockClear();

    for (let i = 0; i < 50; i += 1) {
      const delta: HarnessEvent = {
        type: "message",
        session_id: "s-delta",
        ts: new Date().toISOString(),
        text: `chunk-${i}`,
        payload: { delta: true },
      };
      agyObs.observe(delta);
      codexObs.observe(delta);
    }
    expect(windowChecks).not.toHaveBeenCalled();
  });

  it.each<[string, () => void, boolean]>([
    ["nothing changed", () => {}, true],
    [
      "an Enabled toggle (binding kept)",
      () => credentialUnusableLedger.clearSubject("agy", "acct-a", true),
      true,
    ],
    [
      "a binding-replacing profile mutation",
      () => credentialUnusableLedger.clearSubject("agy", "acct-a", false),
      false,
    ],
    [
      "an open login window on the profile",
      () => bindCredentialMutationWindow((h, p) => h === "agy" && p === "acct-a"),
      false,
    ],
  ])(
    "an AGY execution's continuation fence after %s (first-dispatch binding, this profile only)",
    (_label, change, current) => {
      const { factory } = fixture(() => [agyRow]);
      const observer = factory(agyDispatched());
      expect(observer.bindingCurrent?.()).toBe(true);
      change();
      expect(observer.bindingCurrent?.()).toBe(current);
    },
  );
});
