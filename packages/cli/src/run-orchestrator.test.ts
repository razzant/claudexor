import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { DurableJournal } from "../../daemon/src/store/test-support/fixtures/legacy/journal/index.js";
import { QuotaRegistry, createAccountEvidence } from "@claudexor/daemon";
import type {
  CredentialExecutionObserverFactory,
  CredentialExecutionSubject,
} from "@claudexor/core";
import type { CredentialProfile, HarnessEvent } from "@claudexor/schema";
import { buildRunOrchestrator } from "./run-orchestrator.js";

// The store graph's evidence, injected like the daemon does.
const accounts = createAccountEvidence();
const credentialUnusableLedger = accounts.unusable;

const cleanup: Array<() => void> = [];
afterEach(() => {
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

  it("keeps running-session quota through an unrelated login while refusing stale authentication proof", () => {
    const { quota, factory } = fixture();
    const observer = factory({
      harnessId: "cursor",
      profileId: "work",
      route: "vendor_native",
      requestedModel: "model-a",
    });
    credentialUnusableLedger.noteCredentialChange();
    observer.observe(cooldown("vendor_native"));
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
    expect(quota.read().snapshots).toMatchObject([
      { subject: { harness: "cursor", subject_id: "work" } },
    ]);
    expect(credentialUnusableLedger.live()).toEqual([]);
    expect(credentialUnusableLedger.honored()).toEqual([]);
  });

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
    const { quota, factory } = fixture(unreadable);
    const observer = factory(dispatched(null));
    observer.observe(invoice());
    expect(held(quota)).toEqual([HOLD]);
  });

  it("a moved generation keeps ordinary quota observations without a registry proof", () => {
    const { quota, factory } = fixture(unreadable);
    const observer = factory(dispatched(null));
    credentialUnusableLedger.noteCredentialChange();
    observer.observe(cooldown("vendor_native"));
    expect(quota.read().snapshots).toMatchObject([{ subject: { subject_id: "work" } }]);
    expect(held(quota)).not.toContain(HOLD);
  });
});
