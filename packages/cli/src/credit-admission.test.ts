import { afterEach, describe, expect, it } from "vitest";
import { updateGlobalConfig } from "@claudexor/config";
import { createAccountEvidence, QuotaRegistry, codexCreditAdmission } from "@claudexor/daemon";
import { parseCodexAccountResources, parseCodexRateLimitsResponse } from "@claudexor/harness-codex";
import {
  profileHeadroomBreach,
  profileQuotaBlock,
  selectFromAccountPool,
} from "@claudexor/orchestrator";
import { CredentialProfile, AccountResourceSnapshot, emptyResourceFacet } from "@claudexor/schema";
import { bustLoginCredentialState } from "./credential-status-invalidation.js";
import { admissionSnapshots } from "./credit-admission.js";
import { quotaControlServices } from "./quota-services.js";
import { memoryEventLedger } from "./test-support/memory-event-ledger.js";

const profile = CredentialProfile.parse({
  profile_id: "work",
  harness_id: "codex",
  credential_kind: "config_dir_login",
  display_name: "Work",
  isolation_locator: "/fixture/work",
  allow_credit_spending: true,
});
function fixture(overrides = {}, at = new Date()) {
  const resetsAt = Math.floor(at.getTime() / 1000) + 3600;
  const payload = {
    rateLimitsByLimitId: {
      codex: {
        primary: { usedPercent: 100, resetsAt },
        credits: { hasCredits: true, balance: "4.25" },
        spendControlReached: false,
        rateLimitReachedType: "rate_limit_reached",
        ...overrides,
      },
      image_gen: { primary: { usedPercent: 100, resetsAt } },
    },
  };
  const snapshots = parseCodexRateLimitsResponse(payload, at, "work");
  const resource = AccountResourceSnapshot.parse({
    balances: emptyResourceFacet(),
    spending: emptyResourceFacet(),
    resets: emptyResourceFacet(),
    diagnostics: emptyResourceFacet(),
    ...parseCodexAccountResources(payload, "work", at),
  });
  return { snapshots, resource };
}
describe("Codex credit spending", () => {
  it("uses the same opt-in for pinned, pool, and quota views without modifying journal facts", async () => {
    const { snapshots, resource } = fixture();
    const registry = new QuotaRegistry(memoryEventLedger(new Date().toISOString()), [
      async () => ({ snapshots, resources: [resource] }),
    ]);
    await registry.refresh();
    const api = quotaControlServices(() => registry);
    const pool = () =>
      selectFromAccountPool({
        registry: [profile],
        harnessId: "codex",
        readyProfileIds: new Set(["work"]),
        headroomThreshold: 0.99,
        snapshots: admissionSnapshots(registry),
      });
    const set = (allow?: boolean) =>
      updateGlobalConfig((c) => ({
        ...c,
        credential_profiles: [{ ...profile, allow_credit_spending: allow }],
      }));
    set();
    expect(pool().outcome).toBe("exhausted");
    set(true);
    expect(pool().outcome).toBe("selected");
    const eligible = admissionSnapshots(registry);
    expect(profileQuotaBlock(eligible, "codex", "work", "local_session")).toBeNull();
    expect(profileHeadroomBreach(eligible, "codex", "work", 0.99)).toBeNull();
    expect(
      profileQuotaBlock(eligible, "codex", "work", "local_session", null, undefined, "image"),
    ).toBeTruthy();
    for (const view of [
      undefined,
      "resources",
      "constraint_freshness",
      "resources_freshness",
    ] as const) {
      const row = (await api.quota({ view })).snapshots[0]!;
      expect(row.availability?.state).toBe("available");
      expect(row.constraints[0]?.used_ratio).toBe(1);
    }
    expect((await api.refreshQuota({ view: "resources" })).snapshots[0]?.availability?.state).toBe(
      "available",
    );
    expect((await api.refreshQuota()).snapshots[0]?.availability?.state).toBe("available");
    set(false);
    expect(pool().outcome).toBe("exhausted");
    expect(registry.read().snapshots).toEqual(snapshots);
  });
  it("matches historical weekly windows and keeps a separate reserve or refusal binding", () => {
    const at = new Date();
    const resetsAt = Math.floor(at.getTime() / 1000) + 3600;
    const payload = {
      rateLimits: {
        secondary: { usedPercent: 100, resetsAt },
        credits: { balance: "0.1", hasCredits: true },
      },
    };
    const snapshots = parseCodexRateLimitsResponse(payload, at, "work");
    const { resource } = fixture({}, at);
    Object.assign(resource, parseCodexAccountResources(payload, "work", at));
    const eligible = codexCreditAdmission(snapshots, [resource], [profile]);
    expect(profileQuotaBlock(eligible, "codex", "work", "local_session")).toBeNull();
    const mixed = parseCodexRateLimitsResponse(
      { rateLimits: { ...payload.rateLimits, primary: { usedPercent: 99, resetsAt } } },
      at,
      "work",
    );
    const all = codexCreditAdmission(mixed, [resource], [profile]);
    expect(profileHeadroomBreach(all, "codex", "work", 0.99)?.used_ratio).toBe(0.99);
  });
  afterEach(() => {
    updateGlobalConfig((c) => ({ ...c, credential_profiles: [] }));
  });
  it("admits repeated telemetry but preserves actual refusals across a still-spent poll", async () => {
    const { snapshots, resource } = fixture();
    const registry = new QuotaRegistry(memoryEventLedger(new Date().toISOString()), [
      async () => ({ snapshots, resources: [resource] }),
    ]);
    updateGlobalConfig((c) => ({ ...c, credential_profiles: [profile] }));
    await registry.refresh();
    const event = {
      type: "status",
      ts: new Date().toISOString(),
      session_id: "s",
      credential_profile_id: "work",
      credential_route: "vendor_native",
    };
    const window = snapshots[0]!.constraints[0]!;
    for (const source of ["codex_app_server_event", "codex_rollout"]) {
      registry.ingest("codex", {
        ...event,
        quota: {
          source,
          plan_label: null,
          subject_id: null,
          constraints: [
            {
              ...window,
              resets_at: new Date(Date.parse(window.resets_at!) + 1000).toISOString(),
              id: source === "codex_rollout" ? "primary" : window.id,
            },
          ],
        },
      });
    }
    const block = () =>
      profileQuotaBlock(admissionSnapshots(registry), "codex", "work", "local_session");
    expect(registry.read().snapshots).toHaveLength(3);
    expect(block()).toBeNull();
    registry.ingest("codex", {
      ...event,
      type: "error",
      rate_limit: { resets_at: window.resets_at, retry_delay_ms: null },
    });
    expect(block()?.kind).toBe("cooldown");
    // The rollout and the refusal share a full-snapshot slot. A late
    // measurement must update usage without dropping the refusal.
    registry.ingest("codex", {
      ...event,
      type: "usage",
      ts: new Date(Date.now() + 500).toISOString(),
      quota: { source: "codex_rollout", constraints: [{ ...window, id: "primary" }] },
    });
    expect(block()?.kind).toBe("cooldown");
    const later = new Date(Date.now() + 1000).toISOString();
    snapshots[0]!.observed_at = later;
    resource.balances.observed_at = later;
    await registry.refresh();
    expect(block()?.kind).toBe("cooldown");
  });
  it("agrees across sibling resets and stops trusting credits at a managed login change", async () => {
    const { snapshots, resource } = fixture({
      secondary: { usedPercent: 15, resetsAt: Math.floor(Date.now() / 1000) - 10 },
    });
    const registry = new QuotaRegistry(memoryEventLedger(new Date().toISOString()), [
      async () => ({ snapshots, resources: [resource] }),
    ]);
    updateGlobalConfig((c) => ({ ...c, credential_profiles: [profile] }));
    await registry.refresh();
    const api = quotaControlServices(() => registry);
    expect(registry.read().snapshots[0]?.freshness).toBe("stale");
    expect(
      (await api.quota({ view: "resources_freshness" })).snapshots[0]?.availability?.state,
    ).toBe("available");
    bustLoginCredentialState(
      () => registry,
      createAccountEvidence(),
      { invalidate() {} },
      "codex",
      "work",
    );
    expect((await api.quota()).snapshots[0]?.availability?.state).toBe("exhausted");
  });
  it("prefers measured included headroom over purchased credits", () => {
    const { snapshots, resource } = fixture({
      secondary: { usedPercent: 20, resetsAt: Math.floor(Date.now() / 1000) + 3600 },
    });
    const free = { ...profile, profile_id: "free", allow_credit_spending: false };
    const other = structuredClone(snapshots[0]!);
    other.subject.subject_id = free.profile_id;
    other.constraints[0]!.used_ratio = 0.4;
    const selection = selectFromAccountPool({
      registry: [profile, free],
      harnessId: "codex",
      readyProfileIds: new Set(["work", "free"]),
      headroomThreshold: 1,
      snapshots: codexCreditAdmission([...snapshots, other], [resource], [profile, free]),
    });
    expect(selection).toMatchObject({ outcome: "selected", candidate: { profile: free } });
  });
  it("does not grant credit access from ambiguous legacy spending diagnostics", () => {
    const { snapshots, resource } = fixture({ spendControlReached: true });
    resource.diagnostics.value![0]!.code = "spendControlReached";
    expect(codexCreditAdmission(snapshots, [resource], [profile])).toEqual(snapshots);
  });
  it.each([
    { credits: null },
    { credits: { balance: "0", hasCredits: true } },
    { credits: { balance: "12", hasCredits: false } },
    { credits: { balance: "?", hasCredits: true } },
    { spendControlReached: true },
    { rateLimitReachedType: "workspace_owner_credits_depleted" },
  ])("keeps the window binding for %j", (overrides) => {
    const { snapshots, resource } = fixture(overrides);
    expect(codexCreditAdmission(snapshots, [resource], [profile])).toEqual(snapshots);
  });
  it("requires the same account and fresh observation and preserves independent refusals", () => {
    const { snapshots, resource } = fixture();
    for (const other of [
      { ...resource, target: { ...resource.target, profile_id: "other" } },
      { ...resource, balances: { ...resource.balances, freshness: "stale" as const } },
      { ...resource, balances: { ...resource.balances, observed_at: new Date(0).toISOString() } },
    ])
      expect(codexCreditAdmission(snapshots, [other], [profile])).toEqual(snapshots);
    expect(codexCreditAdmission(snapshots, [resource], [profile], Date.now() + 301000)).toEqual(
      snapshots,
    );
    const blocked = structuredClone(snapshots);
    blocked[0]!.constraints[0]!.cooldown_until = blocked[0]!.constraints[0]!.resets_at;
    expect(codexCreditAdmission(blocked, [resource], [profile])).toEqual(blocked);
    expect(CredentialProfile.safeParse({ ...profile, harness_id: "claude" }).success).toBe(false);
  });
});
