import type { IncomingMessage, ServerResponse } from "node:http";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  CONTROL_QUOTA_SOURCES_HEADER,
  QuotaSource,
  withQuotaAvailability,
  type ControlQuotaResponse,
} from "@claudexor/schema";
import {
  forCredentialProfilesQuotaReader,
  forQuotaSourceReader,
  handleAccountResourceRoute,
} from "./account-resource-routes.js";
import { DaemonControlApiServer, type DaemonFacadeClient } from "./daemon-server.js";
import { parseCredentialProfilesSnapshotQuery } from "./catalog-query.js";
import { OPERATION_CATALOG } from "./operation-catalog.js";
const servers: DaemonControlApiServer[] = [];
afterEach(async () => {
  for (const server of servers.splice(0)) await server.stop();
});
const raw = { snapshots: [], absences: [], refreshed_at: null };
describe("resource wire negotiation and direct reset route", () => {
  it("requires snapshot for the rich atomic Accounts representation", () => {
    expect(() =>
      parseCredentialProfilesSnapshotQuery(
        new URL("http://fixture/v2/credential-profiles?view=resources"),
      ),
    ).toThrow("snapshot=true");
    expect(
      parseCredentialProfilesSnapshotQuery(
        new URL("http://fixture/v2/credential-profiles?snapshot=true&view=resources"),
      ).input,
    ).toEqual({ snapshot: true, view: "resources" });
    expect(
      parseCredentialProfilesSnapshotQuery(
        new URL(
          "http://fixture/v2/credential-profiles?snapshot=true&view=resources&includeApiKeys=true",
        ),
      ).input,
    ).toEqual({ snapshot: true, view: "resources", includeApiKeys: true });
    expect(() =>
      parseCredentialProfilesSnapshotQuery(
        new URL("http://fixture/v2/credential-profiles?snapshot=true&includeApiKeys=true"),
      ),
    ).toThrow("view=resources");
  });
  it("advertises API-key rows on every resources read and refresh it applies to", () => {
    for (const id of ["get:quota", "post:quota", "get:credential-profiles"])
      expect(OPERATION_CATALOG.operations.find((o) => o.id === id)?.parameters).toContainEqual(
        expect.objectContaining({
          name: "includeApiKeys",
          location: "query",
          enum: ["true", "false"],
        }),
      );
  });
  it("advertises the opt-in query and key-required reset operation", () => {
    const catalog = OPERATION_CATALOG;
    expect(catalog.operations.find((o) => o.id === "get:quota")?.parameters).toContainEqual(
      expect.objectContaining({
        name: "view",
        enum: ["resources", "constraint_freshness", "resources_freshness"],
      }),
    );
    expect(catalog.operations.find((o) => o.id === "get:quota")?.parameters).toContainEqual(
      expect.objectContaining({ name: "requestKind", enum: ["text", "image"] }),
    );
    expect(catalog.operations.find((o) => o.id === "post:quota")?.parameters).toContainEqual(
      expect.objectContaining({ name: "view", enum: ["resources"] }),
    );
    expect(catalog.operations.find((o) => o.id === "post:account-resets")).toMatchObject({
      idempotency: "key_required",
      completion: "immediate",
    });
  });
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
    const PRE_819_QUOTA_SOURCES = new Set<string>(
      QuotaSource.options.filter((s) => s !== "agy_rate_limit"),
    );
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
    expect(PRE_819_QUOTA_SOURCES.has(older.body.snapshots[0]!.source)).toBe(true);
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
    expect(forQuotaSourceReader(agyQuota, true).snapshots[0]?.source).toBe("agy_rate_limit");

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
