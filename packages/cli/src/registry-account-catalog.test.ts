import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { HarnessAdapter, HarnessModelSpec } from "@claudexor/core";
import { createCursorAdapter } from "@claudexor/harness-cursor";
import { createFakeHarness } from "@claudexor/harness-fake";
import {
  ControlHarnessAccountModelsResponse,
  CredentialProfile,
  GlobalConfig,
  HarnessModel,
  QuotaSnapshot,
  type HarnessModelContext,
} from "@claudexor/schema";
import { accountObservations } from "./account-observations.js";

beforeEach(() => accountObservations.invalidate());

import { harnessAccountModels } from "./registry.js";

function fixture() {
  const harnessId = "fake-success";
  const profiles = ["a", "b"].map((id) =>
    CredentialProfile.parse({
      profile_id: id,
      harness_id: harnessId,
      display_name: id,
      credential_kind: "config_dir_login",
      isolation_locator: `/catalog-fixture/${id}`,
    }),
  );
  const config = GlobalConfig.parse({ credential_profiles: profiles });
  const models = vi.fn(async (spec?: HarnessModelSpec): Promise<HarnessModel[]> => [
    {
      id: `model-${spec?.credentialProfile?.profile_id}`,
      label: null,
      context_window: spec?.credentialProfile?.profile_id === "b" ? 1000000 : 100000,
      routes: null,
    },
  ]);
  const adapter: HarnessAdapter = {
    ...createFakeHarness(harnessId),
    models,
    probeCredentialProfile: async (profile) => ({
      profile_id: profile.profile_id,
      harness_id: harnessId,
      availability: "available",
      verification: "passed",
      verification_source: "local_store",
      last_verified_at: null,
    }),
  };
  const input = {
    harnessId,
    cwd: "/catalog-fixture",
    config,
    quota: { snapshots: [], absences: [] },
    registry: new Map([[harnessId, adapter]]),
  };
  return { input, models, adapter };
}

describe("account-scoped harness model inventory", () => {
  it("preserves each account's model facts, scopes every query, and never invents a fresh timestamp", async () => {
    const f = fixture();
    const response = await harnessAccountModels(f.input);
    expect(response.partial).toBe(false);
    expect(response.accounts.map((row) => row.catalog?.models)).toEqual([
      [{ id: "model-a", label: null, context_window: 100000, routes: null }],
      [{ id: "model-b", label: null, context_window: 1000000, routes: null }],
    ]);
    expect(
      response.accounts.every(
        (row) => row.catalog?.observedAt === null && row.catalog.provenance === "adapter_models",
      ),
    ).toBe(true);
    expect(f.models.mock.calls.map(([spec]) => spec?.credentialProfile?.profile_id)).toEqual([
      "a",
      "b",
    ]);
    f.models.mockClear();
    const pinned = await harnessAccountModels({ ...f.input, credentialProfileId: "b" });
    expect(pinned.accounts.map((row) => row.credentialProfileId)).toEqual(["b"]);
    expect(f.models).not.toHaveBeenCalled();
    await expect(
      harnessAccountModels({ ...f.input, credentialProfileId: "absent" }),
    ).rejects.toMatchObject({ code: "model_account_unavailable" });
  });

  it("keeps a network failure local to its row and never calls it missing authentication", async () => {
    const f = fixture();
    const original = f.models.getMockImplementation()!;
    f.models.mockImplementation(async (spec) => {
      if (spec?.credentialProfile?.profile_id === "a") throw new Error("transport timeout");
      return original(spec);
    });
    const response = await harnessAccountModels(f.input);
    expect(response.partial).toBe(true);
    expect(response.accounts[0]).toMatchObject({
      availability: "unknown",
      catalog: null,
      problem: { code: "model_catalog_unavailable" },
    });
    expect(response.accounts[1]).toMatchObject({
      availability: "available",
      problem: null,
      catalog: { models: [{ id: "model-b" }] },
    });
  });

  it("reports an account whose probe answered only hint rows as manifest truth, and a live answer as api", async () => {
    // A total producer (claude) answers the frozen hints when it could not read
    // the vendor; that row must not read as a live enumeration of this account.
    const f = fixture();
    const manifest = await f.adapter.discover();
    manifest.capabilities.known_models_verified_against = "hint-fixture";
    f.adapter.discover = async () => manifest;
    f.models.mockImplementation(async (spec) =>
      spec?.credentialProfile?.profile_id === "a"
        ? [{ id: "hint-only", label: null, context_window: null, routes: null, origin: "hint" }]
        : [
            { id: "live-b", label: null, context_window: null, routes: null, origin: "live" },
            { id: "hint-b", label: null, context_window: null, routes: null, origin: "hint" },
          ],
    );
    const response = await harnessAccountModels(f.input);
    expect(response.partial).toBe(false);
    expect(response.accounts[0]?.catalog).toMatchObject({
      source: "manifest",
      verifiedAgainst: "hint-fixture",
      provenance: "manifest",
      models: [{ id: "hint-only", origin: "hint" }],
    });
    // One live row is a vendor answer; the hint rows beside it do not demote it.
    expect(response.accounts[1]?.catalog).toMatchObject({
      source: "api",
      verifiedAgainst: null,
      provenance: "adapter_models",
    });
  });

  it("does not promote a swallowed models error into a confirmed empty inventory", async () => {
    const f = fixture();
    f.models.mockResolvedValue([]);
    const response = await harnessAccountModels(f.input);
    expect(response.partial).toBe(true);
    expect(response.accounts).toMatchObject(
      ["a", "b"].map((credentialProfileId) => ({
        credentialProfileId,
        catalog: null,
        availability: "unknown",
        problem: { code: "model_catalog_unavailable" },
      })),
    );
  });

  it("retains an unavailable row with honest manifest fallback without querying its credentials", async () => {
    const f = fixture();
    const manifest = await f.adapter.discover();
    manifest.capabilities.known_models = [
      { id: "subscription-hint", routes: ["local_session"] },
      { id: "paid-hint", routes: ["api_key"] },
    ];
    manifest.capabilities.known_models_verified_against = "fixture-1";
    f.adapter.discover = async () => manifest;
    f.adapter.probeCredentialProfile = async (profile) => ({
      profile_id: profile.profile_id,
      harness_id: profile.harness_id,
      availability: "unavailable",
      verification: "failed",
      verification_source: "local_store",
      last_verified_at: null,
    });
    const response = await harnessAccountModels(f.input);
    expect(response.accounts[0]).toMatchObject({
      availability: "unavailable",
      problem: { code: "auth_unavailable" },
      catalog: {
        source: "manifest",
        observedAt: null,
        provenance: "manifest",
        verifiedAgainst: "fixture-1",
        models: [{ id: "subscription-hint" }],
      },
    });
    expect(f.models).not.toHaveBeenCalled();
  });

  it("names a vendor location refusal as such, never as a sign-in problem (#793)", async () => {
    const f = fixture();
    f.adapter.probeCredentialProfile = async (profile) => ({
      profile_id: profile.profile_id,
      harness_id: profile.harness_id,
      availability: "available",
      verification: "failed",
      verification_source: "vendor",
      verification_reason: "unsupported_location",
      detail: "fixture vendor sentence",
      last_verified_at: null,
    });
    const response = await harnessAccountModels(f.input);
    expect(response.accounts[0]).toMatchObject({
      availability: "unavailable",
      problem: { code: "account_location_unsupported" },
    });
    expect(JSON.stringify(response.accounts[0]?.problem)).not.toContain("fixture");
    expect(f.models).not.toHaveBeenCalled();
  });

  it("answers an older quota rejection with a newer location refusal, per account (#793)", async () => {
    const f = fixture();
    const refusedAt = "2026-12-13T10:00:01.000Z";
    f.adapter.probeCredentialProfile = async (profile) =>
      profile.profile_id === "a"
        ? {
            profile_id: "a",
            harness_id: profile.harness_id,
            availability: "available",
            verification: "failed",
            verification_source: "vendor",
            verification_reason: "unsupported_location",
            detail: "fixture vendor sentence",
            last_verified_at: refusedAt,
          }
        : {
            profile_id: profile.profile_id,
            harness_id: profile.harness_id,
            availability: "available",
            verification: "passed",
            verification_source: "local_store",
            last_verified_at: null,
          };
    const rejected = (subject_id: string, observed_at: string) => ({
      subject: {
        harness: "fake-success",
        credential_route: "vendor_native" as const,
        plan_label: null,
        subject_id,
      },
      reason: "auth_revoked" as const,
      detail: "fixture quota rejection",
      observed_at,
    });
    const codes = async (at: string) => {
      accountObservations.invalidate();
      const response = await harnessAccountModels({
        ...f.input,
        quota: { snapshots: [], absences: [rejected("a", at), rejected("b", at)] },
      });
      return response.accounts.map((row) => row.problem?.code);
    };
    // The sibling's own rejection stays a sign-in problem either way.
    expect(await codes("2026-12-13T10:00:00.000Z")).toEqual([
      "account_location_unsupported",
      "auth_required",
    ]);
    // A rejection as new as the refusal, or newer, still asks for a sign-in.
    for (const at of [refusedAt, "2026-12-13T10:00:02.000Z"])
      expect(await codes(at)).toEqual(["auth_required", "auth_required"]);
  });

  it("never states the location refusal from a partial or stale tuple (#793)", async () => {
    const f = fixture();
    for (const partial of [
      { availability: "unknown", verification: "not_run", stale: true },
      { availability: "available", verification: "failed", verification_source: "local_store" },
    ] as const) {
      accountObservations.invalidate();
      f.adapter.probeCredentialProfile = async (profile) => ({
        profile_id: profile.profile_id,
        harness_id: profile.harness_id,
        verification_source: "vendor",
        verification_reason: "unsupported_location",
        detail: "fixture vendor sentence",
        last_verified_at: null,
        ...partial,
      });
      const problem = (await harnessAccountModels(f.input)).accounts[0]?.problem;
      expect(problem?.code).not.toBe("account_location_unsupported");
      expect(problem?.message).toBe("The account has no verified current catalog credential");
    }
  });

  it("filters account rows by the requested credential route and rejects a conflicting pin", async () => {
    const f = fixture();
    f.input.config.credential_profiles[1] = CredentialProfile.parse({
      ...f.input.config.credential_profiles[1],
      credential_kind: "api_key",
      isolation_locator: null,
      secret_ref: "openai:api",
    });
    const api = await harnessAccountModels({ ...f.input, route: "api_key" });
    expect(api.accounts.map((row) => row.credentialProfileId)).toEqual(["b"]);
    expect(f.models.mock.calls.map(([spec]) => spec?.credentialProfile?.profile_id)).toEqual(["b"]);
    f.models.mockClear();
    const local = await harnessAccountModels({ ...f.input, route: "local_session" });
    expect(local.accounts.map((row) => row.credentialProfileId)).toEqual(["a"]);
    expect(f.models.mock.calls.map(([spec]) => spec?.credentialProfile?.profile_id)).toEqual(["a"]);
    await expect(
      harnessAccountModels({ ...f.input, route: "local_session", credentialProfileId: "b" }),
    ).rejects.toMatchObject({ code: "model_account_unavailable", status: 409 });
  });
});

it("uses API-key manifest provenance while native accounts retain their own live inventory", async () => {
  const f = fixture();
  const manifest = await f.adapter.discover();
  manifest.capabilities.model_inventory_routes = ["local_session"];
  manifest.capabilities.known_models = [
    { id: "native-hint", routes: ["local_session"] },
    { id: "api-hint", routes: ["api_key"] },
  ];
  manifest.capabilities.known_models_verified_against = "fixture-2";
  const discover = vi.fn(async () => manifest);
  f.adapter.discover = discover;
  f.input.config.credential_profiles[1] = CredentialProfile.parse({
    ...f.input.config.credential_profiles[1],
    credential_kind: "api_key",
    isolation_locator: null,
    secret_ref: "openai:api",
  });
  const response = await harnessAccountModels(f.input);
  expect(response.partial).toBe(false);
  expect(discover).toHaveBeenCalledTimes(1);
  expect(response.accounts[0].catalog).toMatchObject({
    source: "api",
    provenance: "adapter_models",
    models: [{ id: "model-a" }],
  });
  expect(response.accounts[1].catalog).toMatchObject({
    source: "manifest",
    provenance: "manifest",
    observedAt: null,
    verifiedAgainst: "fixture-2",
    models: [{ id: "api-hint", routes: ["api_key"] }],
  });
  expect(f.models).toHaveBeenCalledTimes(1);
  expect(f.models.mock.calls[0][0]?.credentialProfile?.profile_id).toBe("a");
  f.models.mockResolvedValue([]);
  accountObservations.invalidate(); // Explicit refresh requests new evidence.
  const failed = await harnessAccountModels(f.input);
  expect(failed.accounts[0]).toMatchObject({
    catalog: null,
    problem: { code: "model_catalog_unavailable" },
  });
  expect(failed.accounts[1].catalog?.source).toBe("manifest");
});

describe("account catalogs publish the family selectors the spawn can resolve", () => {
  it("a model-id effort carrier publishes each live account's families; hints and other harnesses publish none", async () => {
    const f = fixture();
    const live = (ids: string[]): HarnessModel[] =>
      ids.map((id) => ({ id, label: null, context_window: null, routes: null, origin: "live" }));
    f.models.mockImplementation(async (spec) =>
      spec?.credentialProfile?.profile_id === "a"
        ? live(["grok-4.7-low", "grok-4.7-high", "grok-4.7-high-fast", "composer-2"])
        : [{ id: "grok-4.7-low", label: null, context_window: null, routes: null, origin: "hint" }],
    );
    const plain = ControlHarnessAccountModelsResponse.parse(await harnessAccountModels(f.input));
    expect(plain.accounts.map((row) => row.catalog?.modelFamilies)).toEqual([undefined, undefined]);

    accountObservations.invalidate();
    Object.assign(f.adapter, { effortParameter: "--model" });
    const carrier = ControlHarnessAccountModelsResponse.parse(await harnessAccountModels(f.input));
    expect(carrier.accounts[0]?.catalog?.modelFamilies).toEqual([
      {
        selector: "family/grok-4.7",
        label: null,
        effortLevels: ["low", "high"],
        members: [
          { effort: "low", id: "grok-4.7-low" },
          { effort: "high", id: "grok-4.7-high" },
        ],
      },
    ]);
    // Native rows stay exactly as listed beside the families.
    expect(carrier.accounts[0]?.catalog?.models.map((row) => row.id)).toEqual([
      "grok-4.7-low",
      "grok-4.7-high",
      "grok-4.7-high-fast",
      "composer-2",
    ]);
    expect(carrier.accounts[1]?.catalog).toMatchObject({ source: "manifest" });
    expect(carrier.accounts[1]?.catalog?.modelFamilies).toBeUndefined();
  });
});

describe("account model context offers", () => {
  const offerFor = (key: string): HarnessModelContext => ({
    selector: `context/1m/${key}-high`,
    modelId: `${key}-high`,
    nativeId: `${key}[context=1m,reasoning_effort=high]`,
    context: "1m",
    label: "1M",
    effort: "high",
  });

  it("are read only on request; an unread answer is shared, then read again; a read is kept until Refresh", async () => {
    const f = fixture();
    const offer = offerFor("model-a");
    const list = f.models.getMockImplementation()!;
    f.models.mockImplementation(async (spec) =>
      (await list(spec)).map((row) => ({ ...row, id: `${row.id}-high` })),
    );
    let answerFirst!: (value: null) => void;
    const firstAnswer = new Promise<null>((resolve) => (answerFirst = resolve));
    const reads = { a: 0, b: 0 };
    // Account a's first read gets no answer (refusal, error, no reply); b reads none offered.
    const modelContexts = vi.fn<NonNullable<HarnessAdapter["modelContexts"]>>(async (spec) => {
      const id = spec.credentialProfile?.profile_id as "a" | "b";
      reads[id] += 1;
      if (id === "b") return [];
      return reads.a === 1 ? firstAnswer : [offer];
    });
    f.adapter.modelContexts = modelContexts;
    const join = vi.spyOn(accountObservations, "read");
    const plain = await harnessAccountModels(f.input);
    expect(modelContexts).not.toHaveBeenCalled();
    expect(plain.accounts.map((row) => row.catalog && "modelContexts" in row.catalog)).toEqual([
      false,
      false,
    ]);
    const opted = { ...f.input, includeModelContexts: true };
    const overlapping = [harnessAccountModels(opted), harnessAccountModels(opted)];
    // Both requests are waiting on account a's read before it answers.
    await vi.waitFor(() =>
      expect(
        join.mock.calls.filter(
          ([kind, profile]) => kind.endsWith(":contexts") && profile.profile_id === "a",
        ),
      ).toHaveLength(2),
    );
    await new Promise((resolve) => setTimeout(resolve, 20));
    answerFirst(null);
    for (const response of await Promise.all(overlapping))
      expect(response.accounts.map((row) => row.catalog?.modelContexts)).toEqual([undefined, []]);
    expect(reads).toEqual({ a: 1, b: 1 });
    // The ordinary catalog is the same observation: the opt-in never re-reads it.
    expect(f.models).toHaveBeenCalledTimes(2);
    // A new explicit request reads the unread account again, without Refresh.
    const reopened = await harnessAccountModels(opted);
    expect(reopened.accounts.map((row) => row.catalog?.modelContexts)).toEqual([[offer], []]);
    expect(reads).toEqual({ a: 2, b: 1 });
    // A read answer is kept: neither the opt-in nor the ordinary request reads again.
    const kept = await harnessAccountModels(opted);
    expect(kept.accounts.map((row) => row.catalog?.modelContexts)).toEqual([[offer], []]);
    await harnessAccountModels(f.input);
    expect(reads).toEqual({ a: 2, b: 1 });
    // Refresh (the accounts snapshot) drops exactly the catalog observations, offers included.
    accountObservations.invalidateCatalogs();
    await harnessAccountModels(opted);
    expect(reads).toEqual({ a: 3, b: 2 });
    expect(f.models).toHaveBeenCalledTimes(4);
    join.mockRestore();
  });

  it("keeps a cold mixed Cursor opt-in generation-free, without disabling legacy key inventory", async () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), "cursor-model-contexts-")));
    try {
      vi.stubEnv("CLAUDEXOR_CONFIG_DIR", root);
      vi.stubEnv("CLAUDEXOR_CURSOR_BIN", join(root, "not-installed", "cursor-agent"));
      const home = join(root, "native");
      const cwd = join(root, "repository");
      const config = GlobalConfig.parse({
        credential_profiles: [
          {
            profile_id: "native",
            harness_id: "cursor",
            display_name: "Native",
            credential_kind: "config_dir_login",
            isolation_locator: home,
          },
          {
            profile_id: "key",
            harness_id: "cursor",
            display_name: "Key",
            credential_kind: "api_key",
            secret_ref: "cursor:key",
          },
        ],
      });
      const smokeIsolatedApiKey = vi.fn(async () => ({ ok: true, detail: "fixture proof" }));
      const listCursorAcpModels = vi.fn(async () => [
        {
          value: "alpha",
          configOptions: [
            { id: "context", type: "select", values: [{ value: "1m", name: "1M" }] },
            { id: "reasoning_effort", type: "select", values: [{ value: "high", name: "High" }] },
          ],
        },
      ]);
      const listCursorModels = vi.fn(async (env?: Record<string, string | null | undefined>) => [
        HarnessModel.parse({ id: env?.["CURSOR_API_KEY"] ? "key-model" : "alpha-high" }),
      ]);
      const adapter = createCursorAdapter({
        detectVersion: async () => "cursor-test",
        nativeAuthOk: async () => ({ kind: "authenticated" }),
        cursorApiKey: () => "fixture-not-a-real-key",
        resolveProfileSecret: () => "fixture-not-a-real-key",
        smokeIsolatedApiKey,
        listCursorAcpModels,
        listCursorModels,
      });
      const now = Date.now();
      const blocked = QuotaSnapshot.parse({
        source: "cursor_rate_limit",
        subject: { harness: "cursor", credential_route: "vendor_native", subject_id: "native" },
        freshness: "fresh",
        observed_at: new Date(now).toISOString(),
        constraints: [
          {
            id: "fixture-quota",
            label: "Fixture quota",
            used_ratio: null,
            window_seconds: null,
            resets_at: new Date(now + 60_000).toISOString(),
            cooldown_until: new Date(now + 60_000).toISOString(),
          },
        ],
      });
      const input = {
        harnessId: "cursor",
        cwd,
        config,
        quota: { snapshots: [blocked], absences: [] },
        registry: new Map([["cursor", adapter]]),
      };
      const opted = await harnessAccountModels({ ...input, includeModelContexts: true });
      expect(opted.accounts[0]).toMatchObject({
        availability: "unavailable",
        problem: { code: "subscription_window_exhausted" },
        catalog: { modelContexts: [offerFor("alpha")] },
      });
      expect(opted.accounts[1]).toMatchObject({
        credentialProfileId: "key",
        availability: "unknown",
        catalog: null,
        problem: { code: "model_catalog_unavailable" },
      });
      expect(smokeIsolatedApiKey).not.toHaveBeenCalled();
      expect(listCursorModels).toHaveBeenCalledOnce();
      expect(listCursorAcpModels).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({
          HOME: home,
          CURSOR_CONFIG_DIR: join(home, ".cursor"),
          CURSOR_API_KEY: null,
          AGENT_CLI_CREDENTIAL_STORE: "file",
        }),
        cwd,
        expect.any(AbortSignal),
      );

      const legacy = await harnessAccountModels(input);
      expect(smokeIsolatedApiKey).toHaveBeenCalledOnce();
      expect(listCursorModels).toHaveBeenCalledTimes(2);
      expect(listCursorAcpModels).toHaveBeenCalledOnce();
      expect(legacy.accounts.map((row) => row.catalog?.models[0]?.id)).toEqual([
        "alpha-high",
        "key-model",
      ]);
      expect(legacy.accounts.map((row) => row.catalog?.modelContexts)).toEqual([
        undefined,
        undefined,
      ]);
    } finally {
      accountObservations.invalidate();
      vi.unstubAllEnvs();
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("does not start ACP using a retained flat row after readiness becomes unknown", async () => {
    const f = fixture();
    const onlyA = { ...f.input, credentialProfileId: "a" };
    const modelContexts = vi.fn(async () => []);
    f.adapter.modelContexts = modelContexts;
    const [profile] = f.input.config.credential_profiles;
    const original = await harnessAccountModels(onlyA);
    accountObservations.observeProfile(
      profile,
      {
        identity: null,
        status: {
          profile_id: profile.profile_id,
          harness_id: profile.harness_id,
          availability: "unknown",
          verification: "not_run",
          verification_source: "local_store",
          last_verified_at: null,
          stale: true,
          stale_basis: "last_positive_after_timeout",
          stale_age_ms: 1_000,
        },
      },
      accountObservations.generationFor(profile.harness_id),
    );

    const opted = await harnessAccountModels({ ...onlyA, includeModelContexts: true });
    expect(opted.accounts[0]).toMatchObject({
      availability: "unknown",
      problem: { code: "catalog_account_status_unknown" },
      catalog: original.accounts[0].catalog,
    });
    expect(opted.accounts[0].catalog?.modelContexts).toBeUndefined();
    expect(modelContexts).not.toHaveBeenCalled();
    expect(f.models).toHaveBeenCalledOnce();
  });

  it("keeps an older account result from priming the next flat list after Refresh", async () => {
    const f = fixture();
    const opts = { ...f.input, includeModelContexts: true };
    const row = (key: string) => HarnessModel.parse({ id: `${key}-high` });
    let slowSignal: AbortSignal | undefined;
    let fresh = false;
    f.models.mockImplementation(async (spec) => {
      if (spec?.credentialProfile?.profile_id === "a") return [row(fresh ? "new" : "old")];
      if (fresh) return [row("b")];
      slowSignal = spec?.abortSignal;
      return new Promise<HarnessModel[]>((resolve) =>
        slowSignal?.addEventListener("abort", () => resolve([]), { once: true }),
      );
    });
    const modelContexts = vi.fn<NonNullable<HarnessAdapter["modelContexts"]>>(async (_spec, rows) =>
      rows.map(({ id }) => offerFor(id.slice(0, -"-high".length))),
    );
    f.adapter.modelContexts = modelContexts;
    const preRefresh = harnessAccountModels(opts);
    // A completed a flat read while B still holds the original list request.
    const aFirst = await harnessAccountModels({ ...f.input, credentialProfileId: "a" });
    expect(aFirst.accounts[0].catalog?.models[0].id).toBe("old-high");
    await vi.waitFor(() => expect(slowSignal).toBeDefined());
    fresh = true;
    accountObservations.invalidateCatalogs();
    expect(slowSignal?.aborted).toBe(true);
    expect((await preRefresh).accounts[0].catalog?.modelContexts).toBeUndefined();
    expect(modelContexts).not.toHaveBeenCalled();
    const next = await harnessAccountModels(opts);
    expect(next.accounts.map((r) => r.catalog?.modelContexts)).toEqual([
      [offerFor("new")],
      [offerFor("b")],
    ]);
    expect(modelContexts).toHaveBeenCalledTimes(2);
  });

  it("aborts an abandoned exact ACP observation and lets the next request try again", async () => {
    const f = fixture();
    const opts = { ...f.input, includeModelContexts: true, credentialProfileId: "a" };
    const controller = new AbortController();
    let physical: AbortSignal | undefined;
    const modelContexts = vi.fn<NonNullable<HarnessAdapter["modelContexts"]>>(async (spec) => {
      if (physical) return [];
      physical = spec.abortSignal;
      return new Promise<null>((resolve) =>
        physical?.addEventListener("abort", () => resolve(null), { once: true }),
      );
    });
    f.adapter.modelContexts = modelContexts;
    const request = harnessAccountModels({ ...opts, signal: controller.signal });
    await vi.waitFor(() => expect(physical).toBeDefined());
    const stopped = expect(request).rejects.toMatchObject({ name: "AbortError" });
    controller.abort();
    await stopped;
    expect(physical?.aborted).toBe(true);
    expect((await harnessAccountModels(opts)).accounts[0].catalog?.modelContexts).toEqual([]);
    expect(f.models).toHaveBeenCalledOnce();
    expect(modelContexts).toHaveBeenCalledTimes(2);
  });
});
