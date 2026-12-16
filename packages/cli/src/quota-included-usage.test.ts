import { mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import {
  ControlAccountResetResponse,
  ControlAccountResourcesResponse,
  ControlQuotaQueryResponse,
  ControlQuotaResponse,
  REOPENING_UNKNOWN_COOLDOWN_ID,
  type QuotaAdmissionSnapshot,
  type QuotaConstraint,
  type QuotaSnapshot,
} from "@claudexor/schema";
import { sqlFixture } from "../../daemon/src/store/test-support/sql-fixture.js";
import { accountManagementTarget } from "./account-management.js";
import { accountResetServices } from "./account-reset-services.js";
import { requestCodexAccount } from "./codex-quota-source.js";
import {
  accountResourcesResponse,
  legacyQuotaResponse,
  quotaControlServices,
} from "./quota-services.js";

vi.mock("./account-management.js", async (original) => ({
  ...(await original<typeof import("./account-management.js")>()),
  accountManagementTarget: vi.fn(),
}));
vi.mock("./codex-quota-source.js", async (original) => ({
  ...(await original<typeof import("./codex-quota-source.js")>()),
  requestCodexAccount: vi.fn(),
}));

const reset = "2099-12-30T00:00:00.000Z";
const window: QuotaConstraint = {
  id: "codex:primary",
  label: "Codex primary",
  applies_to_request_kinds: ["text"],
  used_ratio: 0.9,
  window_seconds: 18_000,
  resets_at: reset,
  cooldown_until: null,
};
const denial = {
  state: "exhausted",
  blocking_constraints: ["codex:ordinary_usage_denied"],
  resets_at: null,
  model_scoped_exhaustions: [],
};
const spent = { ...window, used_ratio: 1, resets_at: null };
const measuredExhaustion = { ...denial, blocking_constraints: [spent.id] };

function fixture() {
  const a: QuotaSnapshot = {
    subject: {
      harness: "codex",
      credential_route: "vendor_native",
      plan_label: null,
      subject_id: "a",
    },
    source: "codex_app_server",
    observed_at: new Date().toISOString(),
    freshness: "fresh",
    constraints: [window],
  };
  const b: QuotaSnapshot = {
    ...a,
    subject: { ...a.subject, subject_id: "b" },
    constraints: [{ ...window, used_ratio: 0.25 }],
  };
  const response: ControlQuotaResponse = {
    snapshots: [a, b],
    absences: [],
    refreshed_at: null,
  };
  const admission: { snapshots: QuotaAdmissionSnapshot[] } = {
    snapshots: [{ ...a, includedUsageDenied: true }, b],
  };
  const registry = {
    read: vi.fn(() => response),
    readResources: vi.fn(() => []),
    readAdmission: vi.fn(() => admission),
    readConstraintFreshness: () => ({
      ...response,
      snapshots: response.snapshots.map((row) => ({
        ...row,
        constraints: row.constraints.map((c) => ({ ...c, freshness: row.freshness })),
      })),
    }),
    refreshWithCursor: vi.fn(async () => ({ response, resources: [], admission })),
  };
  return {
    a,
    b,
    response,
    admission,
    registry,
    service: quotaControlServices(() => registry as never),
  };
}

function setMeasured(f: ReturnType<typeof fixture>, overrides: Partial<QuotaSnapshot> = {}) {
  const measured = { ...f.a, constraints: [spent], ...overrides };
  f.response.snapshots[0] = measured;
  // No independent negative allowance observation is present (e.g. a newer
  // confirmed ordinaryUsageAllowed=true cleared it). The measurement remains.
  f.admission.snapshots[0] = measured;
  return measured;
}

describe("fresh measured Codex exhaustion on public quota views", () => {
  it.each([undefined, "resources", "constraint_freshness", "resources_freshness"] as const)(
    "reports the controlling spent window with no reset in GET %s",
    async (view) => {
      const f = fixture();
      const measured = setMeasured(f, {
        constraints: [spent, { ...spent, id: "codex:secondary", window_seconds: 604_800 }],
      });
      const text = await f.service.quota({ view, model: "gpt-6" });
      expect(ControlQuotaQueryResponse.parse(text)).toEqual(text);
      expect(text.snapshots[0]).toMatchObject({
        availability: measuredExhaustion,
        constraints: measured.constraints,
        observed_at: measured.observed_at,
      });
      expect(text.snapshots[0]).not.toHaveProperty("includedUsageDenied");
      expect(text.snapshots[1]!.availability?.state).toBe("available");
      const image = await f.service.quota({ view, requestKind: "image", model: "gpt-image-2" });
      expect(image.snapshots[0]!.availability?.state).toBe("available");
      expect(f.response.snapshots[0]).not.toHaveProperty("availability");
      expect(f.registry.refreshWithCursor).not.toHaveBeenCalled();
    },
  );

  it.each([undefined, "resources"] as const)(
    "uses the fenced measurement for POST and atomic Accounts %s",
    async (view) => {
      const f = fixture();
      const measured = setMeasured(f);
      f.registry.readAdmission.mockReturnValue({ snapshots: [f.a, f.b] });
      const result = await f.service.refreshQuota({ view });
      const wire = view ? ControlAccountResourcesResponse : ControlQuotaResponse;
      expect(wire.parse(result)).toEqual(result);
      expect(result.snapshots[0]!.availability).toEqual(measuredExhaustion);
      // The atomic Accounts operation uses this same refresh cycle and these
      // exact builders, not the passive registry admission read.
      const registry = f.registry as never;
      const scope = { admission: [measured, f.b] };
      const accounts = view
        ? accountResourcesResponse(registry, f.response, [], scope)
        : legacyQuotaResponse(registry, f.response, [], scope);
      expect(wire.parse(accounts)).toEqual(accounts);
      expect(accounts.snapshots[0]!.availability).toEqual(measuredExhaustion);
      expect(f.registry.readAdmission).not.toHaveBeenCalled();
      expect(f.registry.readResources).not.toHaveBeenCalled();
    },
  );

  it.each([
    ["below threshold", { constraints: [{ ...spent, used_ratio: 0.999 }] }],
    ["unmeasured", { constraints: [{ ...spent, used_ratio: null }] }],
    ["elapsed reset", { constraints: [{ ...spent, resets_at: "2000-01-01T00:00:00.000Z" }] }],
    ["image-only window", { constraints: [{ ...spent, applies_to_request_kinds: ["image"] }] }],
    ["stale snapshot", { freshness: "stale" }],
    ["unknown snapshot", { freshness: "unknown" }],
    ["aged fresh label", { observed_at: "2000-01-01T00:00:00.000Z" }],
  ] satisfies [string, Partial<QuotaSnapshot>][])(
    "does not assert a text block for %s",
    async (_case, overrides) => {
      const f = fixture();
      setMeasured(f, overrides);
      expect((await f.service.quota()).snapshots[0]!.availability?.state).toBe("available");
    },
  );

  it("uses exact admission model scope, including the unspecified route", async () => {
    const f = fixture();
    const exact = { ...spent, applies_to_models: ["gpt-6"] };
    setMeasured(f, { constraints: [exact] });
    for (const input of [{}, { model: "gpt-6-fast" }, { model: "unrelated" }]) {
      expect((await f.service.quota(input)).snapshots[0]!.availability?.state).toBe("available");
    }
    expect((await f.service.quota({ model: "gpt-6" })).snapshots[0]!.availability).toMatchObject({
      state: "exhausted",
      blocking_constraints: [spent.id],
      resets_at: null,
      model_scoped_exhaustions: [
        { constraint_id: spent.id, applies_to_models: ["gpt-6"], resets_at: null },
      ],
    });
    setMeasured(f, { constraints: [{ ...exact, applies_to_unspecified_model: true }] });
    expect((await f.service.quota()).snapshots[0]!.availability?.state).toBe("exhausted");
  });

  it("keeps a rollover sibling from hiding fresh exhaustion and stops reporting it after recovery", async () => {
    const f = fixture();
    const measured = setMeasured(f, {
      constraints: [
        { ...spent, id: "expired-sibling", resets_at: "2000-01-01T00:00:00.000Z" },
        spent,
      ],
    });
    f.response.snapshots[0] = { ...measured, freshness: "stale" };
    expect((await f.service.quota()).snapshots[0]).toMatchObject({
      freshness: "stale",
      availability: measuredExhaustion,
    });
    setMeasured(f, { constraints: [{ ...spent, used_ratio: 0.22 }] });
    expect((await f.service.quota()).snapshots[0]!.availability?.state).toBe("available");
  });

  it("only projects a measured denial on its named native Codex snapshot", async () => {
    const f = fixture();
    setMeasured(f);
    f.admission.snapshots = [f.b];
    expect((await f.service.quota()).snapshots[0]!.availability?.state).toBe("available");
    for (const [subject, source] of [
      [{ ...f.a.subject, subject_id: null }, "codex_app_server"],
      [{ ...f.a.subject, credential_route: "managed_api_key" }, "codex_app_server"],
      [{ ...f.a.subject, harness: "claude" }, "claude_oauth_usage"],
    ] as const) {
      setMeasured(f, { subject, source });
      expect((await f.service.quota()).snapshots[0]!.availability?.state).toBe("available");
    }
  });

  it("leaves an explicit denial, a dated spend and an independent cooldown distinct", async () => {
    const f = fixture();
    const measured = setMeasured(f);
    f.admission.snapshots[0] = { ...measured, includedUsageDenied: true };
    expect((await f.service.quota()).snapshots[0]!.availability).toEqual(denial);
    setMeasured(f, { constraints: [{ ...spent, resets_at: reset }] });
    expect((await f.service.quota()).snapshots[0]!.availability).toEqual({
      ...measuredExhaustion,
      resets_at: reset,
    });
    setMeasured(f);
    for (const id of ["cooldown", REOPENING_UNKNOWN_COOLDOWN_ID]) {
      const reactive: QuotaSnapshot = {
        ...f.a,
        source: "codex_rollout",
        constraints: [{ ...window, id, used_ratio: null, resets_at: null, cooldown_until: reset }],
      };
      f.response.snapshots[2] = reactive;
      f.admission.snapshots[2] = reactive;
      const result = await f.service.quota();
      expect(result.snapshots[0]!.availability?.state).toBe("available");
      expect(result.snapshots[2]!.availability).toEqual({
        ...denial,
        state: "cooldown",
        blocking_constraints: [id],
        resets_at: id === "cooldown" ? reset : null,
      });
    }
  });
});

describe("ordinary Codex denial on public quota views", () => {
  it.each([undefined, "resources", "constraint_freshness", "resources_freshness"] as const)(
    "reports the same undated text refusal in %s without changing its measurement",
    async (view) => {
      const f = fixture();
      const text = await f.service.quota({ view, model: "gpt-6" });
      expect(ControlQuotaQueryResponse.parse(text)).toEqual(text);
      expect(text.snapshots[0]).toMatchObject({
        availability: denial,
        constraints: [{ used_ratio: 0.9, resets_at: reset }],
        freshness: "fresh",
      });
      expect(text.snapshots[0]).not.toHaveProperty("includedUsageDenied");
      expect(text.snapshots[1]!.availability?.state).toBe("available");
      const image = await f.service.quota({ view, requestKind: "image", model: "gpt-image-2" });
      expect(image.snapshots[0]!.availability?.state).toBe("available");
      expect(f.response.snapshots[0]).not.toHaveProperty("availability");
      expect(f.admission.snapshots[0]!.includedUsageDenied).toBe(true);
      expect(f.registry.refreshWithCursor).not.toHaveBeenCalled();
    },
  );

  it.each([undefined, "resources"] as const)(
    "uses the exact POST %s refresh cycle, not a later or passive admission read",
    async (view) => {
      const f = fixture();
      // A concurrent later clear is visible on the passive read. It must not
      // be attached to the older refresh response about a denied account.
      f.registry.readAdmission.mockReturnValue({ snapshots: [f.a, f.b] });
      const target = { harness: "codex", profile_id: "b" };
      const result = await f.service.refreshQuota({ view, model: "gpt-6", target });
      const wire = view ? ControlAccountResourcesResponse : ControlQuotaResponse;
      expect(wire.parse(result)).toEqual(result);
      expect(result.snapshots[0]!.availability).toEqual(denial);
      expect(f.registry.readAdmission).not.toHaveBeenCalled();
      expect(f.registry.readResources).not.toHaveBeenCalled();
      expect(f.registry.refreshWithCursor.mock.calls).toEqual([[target]]);
      expect((await f.service.quota()).snapshots[0]!.availability?.state).toBe("available");
    },
  );

  it.each(["dated", "unknown"] as const)(
    "preserves an independent %s refusal on the same subject",
    async (kind) => {
      const f = fixture();
      const id = kind === "dated" ? "cooldown" : REOPENING_UNKNOWN_COOLDOWN_ID;
      const reactive: QuotaSnapshot = {
        ...f.a,
        source: "codex_rollout",
        constraints: [
          {
            ...window,
            id,
            used_ratio: null,
            resets_at: null,
            cooldown_until: reset,
            applies_to_models: ["gpt-6"],
          },
        ],
      };
      f.response.snapshots.push(reactive);
      f.admission.snapshots.push(reactive);
      const covered = await f.service.quota({ model: "gpt-6" });
      expect(covered.snapshots[0]!.availability?.state).toBe("available");
      expect(covered.snapshots[2]!.availability).toMatchObject({
        state: "cooldown",
        blocking_constraints: [id],
        resets_at: kind === "dated" ? reset : null,
      });
      const other = await f.service.quota({ model: "different-model" });
      expect(other.snapshots[0]!.availability).toEqual(denial);
      expect(other.snapshots[2]!.availability?.model_scoped_exhaustions).toHaveLength(1);
    },
  );

  it("keeps the fenced denial in the Codex reset receipt and preserves reset refresh flags", async () => {
    const f = fixture();
    const root = await realpath(await mkdtemp(join(tmpdir(), "included-usage-reset-")));
    const sql = await sqlFixture(root);
    try {
      await writeFile(
        join(root, "auth.json"),
        JSON.stringify({ tokens: { account_id: "fixture" } }),
      );
      vi.mocked(accountManagementTarget).mockReturnValue({
        locator: root,
      } as ReturnType<typeof accountManagementTarget>);
      vi.mocked(requestCodexAccount).mockResolvedValue({ outcome: "reset" });
      const invalidateAccountResources = vi.fn();
      const registry = { ...f.registry, invalidateAccountResources };
      const resetService = accountResetServices(sql.graph.commands, {
        current: () => registry as never,
      });
      const target = { harness: "codex", profile_id: "b" };
      const receipt = await resetService.createAccountReset({
        request: { target, offer_id: "codex_granted" },
        idempotencyKey: "reset-fixture",
        clientId: "test",
      });
      expect(ControlAccountResetResponse.parse(receipt)).toEqual(receipt);
      expect(receipt.outcome).toBe("reset");
      expect(receipt.resources?.snapshots[0]!.availability).toEqual(denial);
      expect(receipt.resources?.snapshots[1]!.availability?.state).toBe("available");
      expect(invalidateAccountResources.mock.calls).toEqual([[target]]);
      expect(registry.refreshWithCursor.mock.calls).toEqual([[target, true, true]]);
      expect(registry.readAdmission).not.toHaveBeenCalled();
      expect(requestCodexAccount).toHaveBeenCalledOnce();
    } finally {
      await sql.close();
      await rm(root, { recursive: true, force: true });
    }
  });
});
