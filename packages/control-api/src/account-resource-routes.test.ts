import type { IncomingMessage, ServerResponse } from "node:http";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  CONTROL_ACCOUNT_ORDER_HEADER,
  CONTROL_ACCOUNT_POLICY_HEADER,
  CONTROL_ATTACHMENT_INPUT_LIMITS_HEADER,
  CONTROL_PROFILE_REASONS_HEADER,
  CONTROL_QUOTA_SOURCES_HEADER,
  ControlSettingsSnapshot,
  ControlCredentialProfilesResourcesResponse,
  ControlCredentialProfilesSnapshotResponse,
  HarnessManifest,
  QuotaSource,
  withQuotaAvailability,
  type ControlQuotaResponse,
} from "@claudexor/schema";
import {
  ControlCredentialProfilesResourcesResponse as ReleasedResources,
  ControlCredentialProfilesSnapshotResponse as ReleasedSnapshot,
} from "../../daemon/src/store/test-support/fixtures/legacy/schema/credential-profile-snapshot.js";
import {
  accountPoolView,
  credentialProfilesReadView,
  settingsResponseSchema,
  forCredentialProfilesQuotaReader,
  forProfileReasonReader,
  handleAccountResourceRoute,
} from "./account-resource-routes.js";
import { DaemonControlApiServer, type DaemonFacadeClient } from "./daemon-server.js";
import { OPERATION_CATALOG } from "./operation-catalog.js";
const servers: DaemonControlApiServer[] = [];
afterEach(async () => {
  for (const server of servers.splice(0)) await server.stop();
});
const raw = { snapshots: [], absences: [], refreshed_at: null };
describe("resource wire negotiation and direct reset route", () => {
  it("serves legacy/rich quota and reset even while inference enqueue is unavailable", async () => {
    const enqueue = vi.fn(async () => {
      throw new Error("inference capacity saturated");
    });
    const request = {
      target: { harness: "codex", profile_id: "codex-default" },
      offer_id: "codex_granted",
    };
    const receipt = {
      id: "account-reset-test",
      request,
      state: "completed",
      created_at: "2026-10-09T12:00:00Z",
      completed_at: "2026-10-09T12:00:01Z",
      outcome: "reset",
      detail: null,
      readback: { state: "failed", attempted_at: "2026-10-09T12:00:01Z", detail: "offline" },
      resources: { ...raw, resources: [] },
    };
    const createAccountReset = vi.fn(async () => receipt);
    const quota = vi.fn(async (input) =>
      input?.view === "resources_freshness"
        ? {
            ...raw,
            resources: [],
            availability_scope: {
              basis: "quota_block",
              model: input.model ?? null,
              requestKind: input.requestKind ?? "text",
            },
          }
        : input?.view === "resources"
          ? { ...raw, resources: [] }
          : raw,
    );
    const refreshQuota = vi.fn(async (input) => (input?.view ? { ...raw, resources: [] } : raw));
    const server = new DaemonControlApiServer({
      token: "fixture",
      daemon: { enqueue } as unknown as DaemonFacadeClient,
      services: {
        quota,
        refreshQuota,
        createAccountReset,
        accountReset: async () => receipt,
      },
    });
    servers.push(server);
    const { host, port } = await server.start();
    const call = (path: string, body?: unknown, key?: string) =>
      fetch(`http://${host}:${port}/v2${path}`, {
        method: body ? "POST" : "GET",
        headers: {
          Authorization: "Bearer fixture",
          "X-Claudexor-Protocol-Major": "3",
          ...(key ? { "Idempotency-Key": key } : {}),
          "Content-Type": "application/json",
        },
        ...(body ? { body: JSON.stringify(body) } : {}),
      });
    expect(await (await call("/quota")).json()).toEqual(raw);
    expect(await (await call("/quota?view=resources")).json()).toEqual({ ...raw, resources: [] });
    for (const view of ["resources", "constraint_freshness", "resources_freshness"]) {
      expect((await call(`/quota?view=${view}&requestKind=image&model=gpt-image-2`)).status).toBe(
        200,
      );
      expect(quota).toHaveBeenLastCalledWith({ view, requestKind: "image", model: "gpt-image-2" });
    }
    for (const query of [
      "requestKind=image&requestKind=text",
      "requestKind=other",
      "model=",
      "model=x&model=y",
      "view=resources&view=resources",
    ])
      expect((await call(`/quota?${query}`)).status).toBe(400);
    expect((await call("/quota?view=resources", { target: request.target })).status).toBe(200);
    expect(refreshQuota).toHaveBeenLastCalledWith({ target: request.target, view: "resources" });
    expect((await call("/quota?view=resources&includeApiKeys=true")).status).toBe(200);
    expect(quota).toHaveBeenLastCalledWith({ view: "resources", includeApiKeys: true });
    const defaultRoute = { harness: "openrouter", profile_id: null };
    expect(
      (await call("/quota?view=resources&includeApiKeys=true", { target: defaultRoute })).status,
    ).toBe(200);
    expect(refreshQuota).toHaveBeenLastCalledWith({
      target: defaultRoute,
      view: "resources",
      includeApiKeys: true,
    });
    expect((await call("/quota?view=resources&includeApiKeys=maybe")).status).toBe(400);
    expect(
      (
        await call("/quota?view=resources", {
          target: request.target,
          requestKind: "image",
          model: "gpt-image-2",
        })
      ).status,
    ).toBe(200);
    expect(refreshQuota).toHaveBeenLastCalledWith({
      target: request.target,
      requestKind: "image",
      model: "gpt-image-2",
      view: "resources",
    });
    const reset = await call("/account-resets", request, "same-key");
    expect(reset.status).toBe(200);
    expect(await reset.json()).toEqual(receipt);
    expect(createAccountReset).toHaveBeenCalledWith({
      request,
      idempotencyKey: "same-key",
      clientId: "control-api",
    });
    expect(await (await call("/account-resets/account-reset-test")).json()).toEqual(receipt);
    expect((await call("/account-resets", request)).status).toBe(400);
    expect(enqueue).not.toHaveBeenCalled();
  });

  it("projects agy_rate_limit as 6.6.4-compatible claude_api_retry without x-claudexor-quota-sources: 1 and keeps agy_rate_limit when opted in (#819)", async () => {
    const future = "2099-01-01T15:32:04.000Z";
    const agyQuota: ControlQuotaResponse = withQuotaAvailability(
      {
        snapshots: [
          {
            subject: {
              harness: "agy",
              credential_route: "vendor_native",
              plan_label: null,
              subject_id: "acct-a",
            },
            source: "agy_rate_limit",
            observed_at: "2099-01-01T12:00:00.000Z",
            freshness: "fresh",
            constraints: [
              {
                id: "cooldown:model:claude-opus-4-6-thinking",
                label: "Cooldown",
                applies_to_models: ["claude-opus-4-6-thinking"],
                applies_to_model_prefixes: ["claude-", "gpt-"],
                used_ratio: null,
                window_seconds: null,
                resets_at: future,
                cooldown_until: future,
              },
            ],
          },
        ],
        absences: [],
        refreshed_at: null,
      },
      { now: new Date("2099-01-01T12:01:00.000Z"), model: "claude-opus-5-5-high" },
    );

    const invoke = async (headers: Record<string, string>) => {
      const responseHeaders = new Map<string, string>();
      let statusCode = 0;
      let body: unknown;
      const handled = await handleAccountResourceRoute(
        {
          services: { quota: async () => agyQuota },
          readBody: async () => ({}),
          json: (_res, status, payload) => {
            statusCode = status;
            body = payload;
          },
          requestError: (_res, err) => {
            throw err;
          },
        },
        "GET",
        "/quota",
        new URL("http://fixture/v2/quota"),
        { headers } as IncomingMessage,
        {
          setHeader: (name: string, value: string) => {
            responseHeaders.set(name.toLowerCase(), value);
          },
        } as unknown as ServerResponse,
      );
      expect(handled).toBe(true);
      return { statusCode, body: body as ControlQuotaResponse, vary: responseHeaders.get("vary") };
    };

    // Older 6.6.4 client (omits x-claudexor-quota-sources): decodes cleanly under pre-#819 enum.
    const older = await invoke({});
    expect(older.statusCode).toBe(200);
    expect(older.vary).toBe(CONTROL_QUOTA_SOURCES_HEADER);
    expect(older.body.snapshots).toHaveLength(1);
    expect(QuotaSource.safeParse(older.body.snapshots[0]!.source).success).toBe(true);
    expect(older.body.snapshots[0]).toMatchObject({
      subject: { harness: "agy", subject_id: "acct-a" },
      source: "claude_api_retry",
      availability: { state: "cooldown", resets_at: future },
      constraints: [
        expect.objectContaining({
          applies_to_models: ["claude-opus-4-6-thinking"],
          applies_to_model_prefixes: ["claude-", "gpt-"],
          resets_at: future,
          cooldown_until: future,
        }),
      ],
    });
    expect(older.body.snapshots[0]!.snapshot_id).toContain("claude_api_retry");

    // Current client (sends x-claudexor-quota-sources: 1): receives agy_rate_limit verbatim.
    const current = await invoke({ [CONTROL_QUOTA_SOURCES_HEADER]: "1" });
    expect(current.statusCode).toBe(200);
    expect(current.vary).toBe(CONTROL_QUOTA_SOURCES_HEADER);
    expect(current.body.snapshots[0]?.source).toBe("agy_rate_limit");
    expect(current.body.snapshots[0]?.snapshot_id).toContain("agy_rate_limit");

    // Credential-profiles snapshot wrapper applies the same rule.
    const wrapped = forCredentialProfilesQuotaReader({ profiles: [], quota: agyQuota }, false) as {
      quota: ControlQuotaResponse;
    };
    expect(wrapped.quota.snapshots[0]?.source).toBe("claude_api_retry");

    // Catalog advertises the opt-in header on all quota-bearing operations.
    for (const [method, path] of [
      ["GET", "/v2/quota"],
      ["POST", "/v2/quota"],
      ["GET", "/v2/credential-profiles"],
      ["POST", "/v2/account-resets"],
      ["GET", "/v2/account-resets/:id"],
    ] as const) {
      expect(
        OPERATION_CATALOG.operations.find((o) => o.method === method && o.path === path)
          ?.parameters,
      ).toContainEqual(
        expect.objectContaining({
          name: CONTROL_QUOTA_SOURCES_HEADER,
          location: "header",
          enum: ["1"],
        }),
      );
    }
  });
});

describe("typed vendor reason negotiation (#793)", () => {
  const profile = {
    profile_id: "work",
    harness_id: "agy",
    display_name: "Work",
    credential_kind: "config_dir_login",
    isolation_locator: "/fixture/profiles/agy-work",
    secret_ref: null,
    enabled: true,
    created_at: null,
  };
  const status = {
    profile_id: "work",
    harness_id: "agy",
    availability: "available",
    verification: "failed",
    verification_source: "vendor",
    verification_reason: "unsupported_location",
    detail: "Fixture vendor sentence.",
    last_verified_at: null,
  };
  const { verification_reason: _reason, ...legacyStatus } = status;

  it("keeps the exact earlier status shape for readers that did not opt in", () => {
    const listing = { profiles: [{ profile, status, identity: null }], harnessAccounts: [] };
    const older = forProfileReasonReader(listing, false) as typeof listing;
    expect(older.profiles[0]?.status).toEqual(legacyStatus);
    expect(Object.keys(older.profiles[0]!)).toEqual(["profile", "status", "identity"]);
    expect(forProfileReasonReader(listing, true)).toBe(listing);
    expect(forProfileReasonReader({ profile, status }, false)).toEqual({
      profile,
      status: legacyStatus,
    });
    const passed = { profile, status: legacyStatus };
    expect(forProfileReasonReader(passed, false)).toBe(passed);
  });

  it("serves every listing variant and receipt per reader, varying on the header", async () => {
    const listing = { profiles: [{ profile, status, identity: null }], harnessAccounts: [] };
    const git = {
      status: "available",
      version: "git version test",
      detail: null,
      remediation: null,
    };
    const server = new DaemonControlApiServer({
      token: "fixture",
      daemon: {} as unknown as DaemonFacadeClient,
      services: {
        credentialProfiles: async (input) =>
          input?.snapshot
            ? {
                ...listing,
                accountPools: [],
                harnesses: [],
                git,
                quota: input.view === "resources" ? { ...raw, resources: [] } : raw,
                quotaEventCursor: "fixture-cursor",
              }
            : { ...listing, accountPools: [] },
        createCredentialProfile: async () => ({ profile, status }),
        updateCredentialProfile: async () => ({ profile, status }),
      },
    });
    servers.push(server);
    const { host, port } = await server.start();
    // A reader without the reasons opt-in still sends another opt-in header.
    const call = async (method: string, path: string, optIn: boolean, body?: unknown) => {
      const response = await fetch(`http://${host}:${port}/v2${path}`, {
        method,
        headers: {
          Authorization: "Bearer fixture",
          "X-Claudexor-Protocol-Major": "3",
          "Content-Type": "application/json",
          ...(method === "POST" ? { "Idempotency-Key": `fixture-${optIn}` } : {}),
          [optIn ? CONTROL_PROFILE_REASONS_HEADER : CONTROL_QUOTA_SOURCES_HEADER]: "1",
          [CONTROL_ATTACHMENT_INPUT_LIMITS_HEADER]: "1",
        },
        ...(body ? { body: JSON.stringify(body) } : {}),
      });
      expect(response.status).toBe(200);
      const vary = method === "GET" ? [CONTROL_QUOTA_SOURCES_HEADER] : [];
      vary.push(CONTROL_PROFILE_REASONS_HEADER);
      if (method === "GET") vary.push(CONTROL_ACCOUNT_ORDER_HEADER, CONTROL_ACCOUNT_POLICY_HEADER);
      if (path.includes("snapshot=true")) vary.push(CONTROL_ATTACHMENT_INPUT_LIMITS_HEADER);
      expect(response.headers.get("vary")).toBe(vary.join(", "));
      return (await response.json()) as { status?: unknown; profiles?: { status: unknown }[] };
    };
    for (const optIn of [false, true]) {
      const expected = optIn ? status : legacyStatus;
      for (const query of ["", "?snapshot=true", "?snapshot=true&view=resources"])
        expect((await call("GET", `/credential-profiles${query}`, optIn)).profiles).toEqual([
          { profile, status: expected, identity: null },
        ]);
      const created = await call("POST", "/credential-profiles", optIn, {
        harnessId: "agy",
        profileId: "work",
      });
      expect(created.status).toEqual(expected);
      const updated = await call("PATCH", "/credential-profiles/agy/work", optIn, {
        enabled: true,
      });
      expect(updated.status).toEqual(expected);
    }
  });

  it.each([false, true])("negotiates Accounts attachment limits (%s)", async (resources) => {
    const attachment = {
      kind: "file",
      mime_types: ["application/pdf"],
      max_bytes: 100,
      max_count: 10,
      transport: "base64_stream",
    };
    const extended = { ...attachment, max_total_bytes: 400, max_turn_bytes: 500 };
    const manifest = HarnessManifest.parse({
      id: "agy",
      display_name: "Fixture",
      kind: "local_cli",
      provider_family: "local",
      capabilities: { explain: true },
      capability_profile: { attachment_inputs: [extended] },
    });
    const quota = withQuotaAvailability({
      ...raw,
      snapshots: [
        {
          subject: {
            harness: "agy",
            credential_route: "vendor_native",
            plan_label: null,
            subject_id: "fixture",
          },
          source: "agy_rate_limit",
          observed_at: "2099-01-01T12:00:00Z",
          freshness: "fresh",
          constraints: [],
        },
      ],
    });
    const snapshot = {
      profiles: [{ profile, status, identity: null }],
      harnessAccounts: [],
      accountPools: [],
      harnesses: [
        { id: "agy", status: "ok", manifest },
        { id: "absent", status: "unavailable", manifest: null },
      ],
      git: { status: "available", version: "git version test", detail: null, remediation: null },
      quota: resources ? { ...quota, resources: [] } : quota,
      quotaEventCursor: "fixture-cursor",
    };
    const credentialProfiles = vi.fn(async () => snapshot);
    const server = new DaemonControlApiServer({
      token: "fixture",
      daemon: {} as DaemonFacadeClient,
      services: { credentialProfiles },
    });
    servers.push(server);
    const { host, port } = await server.start();
    const query = resources ? "snapshot=true&view=resources&includeApiKeys=true" : "snapshot=true";
    const read = async (headers: Record<string, string>) => {
      const response = await fetch(`http://${host}:${port}/v2/credential-profiles?${query}`, {
        headers: {
          Authorization: "Bearer fixture",
          "X-Claudexor-Protocol-Major": "3",
          ...headers,
        },
      });
      const payload: unknown = await response.json();
      expect(response.status, JSON.stringify(payload)).toBe(200);
      expect(response.headers.get("vary")).toBe(
        [
          CONTROL_QUOTA_SOURCES_HEADER,
          CONTROL_PROFILE_REASONS_HEADER,
          CONTROL_ACCOUNT_ORDER_HEADER,
          CONTROL_ACCOUNT_POLICY_HEADER,
          CONTROL_ATTACHMENT_INPUT_LIMITS_HEADER,
        ].join(", "),
      );
      expect(credentialProfiles).toHaveBeenLastCalledWith(
        resources
          ? { snapshot: true, view: "resources", includeApiKeys: true }
          : { snapshot: true },
      );
      return payload;
    };
    const oldSchema = resources ? ReleasedResources : ReleasedSnapshot;
    const newSchema = resources
      ? ControlCredentialProfilesResourcesResponse
      : ControlCredentialProfilesSnapshotResponse;
    const limitsOnly = await read({ [CONTROL_ATTACHMENT_INPUT_LIMITS_HEADER]: "1" });
    const oldWire = await read({});
    expect(await read({ [CONTROL_ATTACHMENT_INPUT_LIMITS_HEADER]: "2" })).toEqual(oldWire);
    const old = oldSchema.parse(oldWire);
    expect(old.harnesses[0]?.manifest?.capability_profile.attachment_inputs).toEqual([attachment]);
    expect(old.harnesses[1]?.manifest).toBeNull();
    expect(oldSchema.safeParse(limitsOnly).success).toBe(false);
    const optedIn = newSchema.parse(limitsOnly);
    expect(optedIn.harnesses[0]?.manifest?.capability_profile.attachment_inputs).toEqual([
      extended,
    ]);
    expect(optedIn.profiles[0]?.status).toEqual(legacyStatus);
    expect(optedIn.quota.snapshots[0]?.source).toBe("claude_api_retry");

    const otherOptIns = {
      [CONTROL_PROFILE_REASONS_HEADER]: "1",
      [CONTROL_QUOTA_SOURCES_HEADER]: "1",
    };
    for (const withLimits of [false, true]) {
      const reply = newSchema.parse(
        await read({
          ...otherOptIns,
          ...(withLimits ? { [CONTROL_ATTACHMENT_INPUT_LIMITS_HEADER]: "1" } : {}),
        }),
      );
      expect(reply.profiles[0]?.status).toEqual(status);
      expect(reply.quota.snapshots[0]?.source).toBe("agy_rate_limit");
      expect(reply.quotaEventCursor).toBe("fixture-cursor");
      expect(reply.harnesses[0]?.manifest?.capability_profile.attachment_inputs).toEqual([
        withLimits ? extended : attachment,
      ]);
    }
    expect(manifest.capability_profile.attachment_inputs).toEqual([extended]);
  });

  it("advertises the opt-in header on every operation that returns a profile status", () => {
    for (const [method, path] of [
      ["GET", "/v2/credential-profiles"],
      ["POST", "/v2/credential-profiles"],
      ["PATCH", "/v2/credential-profiles/:harness/:profileId"],
    ] as const) {
      expect(
        OPERATION_CATALOG.operations.find((o) => o.method === method && o.path === path)
          ?.parameters,
      ).toContainEqual(
        expect.objectContaining({
          name: CONTROL_PROFILE_REASONS_HEADER,
          location: "header",
          enum: ["1"],
        }),
      );
    }
  });
});

describe("account order negotiation (INV-135)", () => {
  const pool = { harness_id: "codex", next_up: { kind: "profile", profileId: "work" } };
  const ordered = { ...pool, order: "weekly_reset_first" };
  const policy = {
    accounts: [
      {
        profile_id: "work",
        role: "reserve",
        weekly_keep_percent: 20,
        shared_with: [],
        bonus_expires_at: null,
        extra_usage_enabled: null,
        excluded_reason: null,
      },
    ],
    prioritize_expiring_bonus: true,
    skip_extra_usage: false,
  };
  const accountPools = [{ ...ordered, policy }];
  const listing = { profiles: [], harnessAccounts: [], accountPools };
  const orderHeader = { [CONTROL_ACCOUNT_ORDER_HEADER]: "1" };
  const policyHeader = { [CONTROL_ACCOUNT_POLICY_HEADER]: "1" };
  it("keeps the old strict settings shape and preserves order independent of account policy", () => {
    const legacy = ControlSettingsSnapshot.parse({
      harnesses: { claude: { profileOrder: "weekly_reset_first", profileLimitAction: "ask" } },
      profileOrders: { claude: ["default", "weekly_reset_first"] },
      notes: ["fixture"],
    });
    const snapshot = {
      ...legacy,
      profilePolicySupport: { claude: ["role", "prioritizeExpiringBonus", "skipExtraUsage"] },
      harnesses: {
        claude: {
          ...legacy.harnesses.claude,
          accountPolicies: { work: { role: "manual" } },
          prioritizeExpiringBonus: true,
          skipExtraUsage: false,
        },
      },
    };
    const res = { appendHeader: vi.fn() } as unknown as ServerResponse;
    const read = (headers: Record<string, string>) =>
      settingsResponseSchema({ headers } as IncomingMessage, res).parse(snapshot);
    expect(read({})).toStrictEqual(legacy);
    expect(read(orderHeader)).toStrictEqual(legacy);
    expect(read({ [CONTROL_ACCOUNT_POLICY_HEADER]: "2" })).toStrictEqual(legacy);
    expect(read(policyHeader)).toStrictEqual(snapshot);
    expect(res.appendHeader).toHaveBeenCalledWith("Vary", CONTROL_ACCOUNT_POLICY_HEADER);
    for (const method of ["GET", "POST"])
      expect(
        OPERATION_CATALOG.operations.find((o) => o.method === method && o.path === "/v2/settings")
          ?.parameters,
      ).toContainEqual(
        expect.objectContaining({
          name: CONTROL_ACCOUNT_POLICY_HEADER,
          location: "header",
          enum: ["1"],
        }),
      );
  });
  const variants = [
    [{}, pool],
    [orderHeader, ordered],
    [policyHeader, { ...pool, policy }],
    [{ ...orderHeader, ...policyHeader }, accountPools[0]],
    [{ ...orderHeader, [CONTROL_ACCOUNT_POLICY_HEADER]: "2" }, ordered],
  ] as const;

  it("negotiates account policy independently and keeps cached answers intact", () => {
    const res = { appendHeader: vi.fn(), setHeader: vi.fn() } as unknown as ServerResponse;
    for (const [headers, expected] of variants) {
      const req = { headers } as IncomingMessage;
      expect(accountPoolView(req, res)({ accountPools })).toEqual({ accountPools: [expected] });
      for (const query of ["", "?snapshot=true", "?snapshot=true&view=resources"]) {
        const url = new URL("http://fixture.invalid/v2/credential-profiles" + query);
        expect(credentialProfilesReadView(req, res, url).transform(listing)).toEqual({
          ...listing,
          accountPools: [expected],
        });
      }
    }
    expect(accountPools).toEqual([{ ...ordered, policy }]);
    expect(res.appendHeader).toHaveBeenCalledWith("Vary", CONTROL_ACCOUNT_POLICY_HEADER);
    expect(res.appendHeader).toHaveBeenCalledWith("Vary", CONTROL_ACCOUNT_ORDER_HEADER);
    for (const path of ["/v2/account-pools", "/v2/credential-profiles"])
      for (const name of [CONTROL_ACCOUNT_ORDER_HEADER, CONTROL_ACCOUNT_POLICY_HEADER])
        expect(
          OPERATION_CATALOG.operations.find((o) => o.method === "GET" && o.path === path)
            ?.parameters,
        ).toContainEqual(expect.objectContaining({ name, location: "header", enum: ["1"] }));
  });

  it("answers only the opted-in fields of a pool, varying on both headers", async () => {
    const git = { status: "available", version: null, detail: null, remediation: null };
    const server = new DaemonControlApiServer({
      token: "fixture",
      daemon: {} as unknown as DaemonFacadeClient,
      services: {
        accountPools: async () => ({ accountPools }),
        credentialProfiles: async (input) =>
          input?.snapshot
            ? {
                ...listing,
                harnesses: [],
                git,
                quota: input.view === "resources" ? { ...raw, resources: [] } : raw,
                quotaEventCursor: "fixture-cursor",
              }
            : listing,
      },
    });
    servers.push(server);
    const { host, port } = await server.start();
    const read = async (path: string, order: Record<string, string>) => {
      const response = await fetch(`http://${host}:${port}/v2${path}`, {
        headers: {
          Authorization: "Bearer fixture",
          "X-Claudexor-Protocol-Major": "3",
          // Released clients already ask for these and read a pool by its exact earlier shape.
          [CONTROL_PROFILE_REASONS_HEADER]: "1",
          [CONTROL_QUOTA_SOURCES_HEADER]: "1",
          ...order,
        },
      });
      expect(response.status).toBe(200);
      expect(response.headers.get("vary")?.split(", ")).toContain(CONTROL_ACCOUNT_ORDER_HEADER);
      expect(response.headers.get("vary")?.split(", ")).toContain(CONTROL_ACCOUNT_POLICY_HEADER);
      return ((await response.json()) as typeof listing).accountPools;
    };
    for (const path of [
      "/account-pools",
      "/credential-profiles",
      "/credential-profiles?snapshot=true",
      "/credential-profiles?snapshot=true&view=resources",
    ]) {
      for (const [headers, expected] of variants)
        expect(await read(path, headers), path).toEqual([expected]);
      // The attachment-limits opt-in picks another response schema.
      const limits = { [CONTROL_ATTACHMENT_INPUT_LIMITS_HEADER]: "1" };
      expect(await read(path, limits), path).toEqual([pool]);
      expect(await read(path, { ...limits, ...orderHeader }), path).toEqual([ordered]);
      expect(await read(path, { ...limits, ...orderHeader, ...policyHeader }), path).toEqual(
        accountPools,
      );
    }
  });
});
