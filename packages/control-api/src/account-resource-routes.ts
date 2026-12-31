import type { IncomingMessage, ServerResponse } from "node:http";
import {
  CONTROL_ACCOUNT_ORDER_HEADER,
  CONTROL_ACCOUNT_POLICY_HEADER,
  CONTROL_PROFILE_REASONS_HEADER,
  CONTROL_QUOTA_SOURCES_HEADER,
  AccountCreditClient,
  ControlAccountCreditsResponse,
  ControlAccountCreditsUpdateRequest,
  ControlAccountResourcesResponse,
  ControlAccountRoutingEvidenceResponse,
  type ControlCredentialProfilesQueryResponse,
  ControlCredentialProfilesResponse,
  ControlSettingsSnapshot,
  ControlQuotaFreshnessResponse,
  ControlAccountResourcesFreshnessResponse,
  ControlQuotaResponse,
  ControlQuotaReadRequest,
  ControlQuotaRefreshRequest,
  ControlAccountResetRequest,
  ControlAccountResetResponse,
  type ControlHarnessAccountPool,
  quotaSnapshotIdentity,
  type QuotaSnapshot,
} from "@claudexor/schema";
import type { DaemonControlApiOptions } from "./daemon-server.js";
import type { OperationDraft } from "./operation-draft.js";
import { attachmentInputSchemas } from "./attachment-input-projection.js";
import {
  parseCredentialProfilesSnapshotQuery,
  quotaReadViewQuery,
  resourceViewQuery,
} from "./catalog-query.js";
import { assertOnlyQueryParams, optionalBooleanQuery, singleQuery } from "./query.js";
import { requiredIdempotencyKey } from "./run-start.js";
import {
  ACCOUNT_ORDER_HEADER,
  ACCOUNT_POLICY_HEADER,
  ATTACHMENT_INPUT_LIMITS_HEADER,
  PROFILE_REASONS_HEADER,
  queryParam,
  QUOTA_READ_PARAMETERS,
  QUOTA_SOURCES_HEADER,
} from "./operation-parameters.js";

/** Whether the caller opted into post-6.6.4 `QuotaSource` names (`agy_rate_limit`). */
function wantsQuotaSources(req: IncomingMessage): boolean {
  return req.headers[CONTROL_QUOTA_SOURCES_HEADER] === "1";
}

/** Project quota snapshots at the HTTP wire boundary for pre-`agy_rate_limit`
 * (6.6.4) strict readers: remap `agy_rate_limit` to `claude_api_retry` (same
 * reactive traits, valid in 6.6.4's closed enum) and recompute `snapshot_id`,
 * preserving subject, constraints, model scope, resets and availability. */
export function forQuotaSourceReader<T extends { snapshots: readonly QuotaSnapshot[] }>(
  payload: T,
  optIn: boolean,
): T {
  if (optIn || !payload.snapshots.some((s) => s.source === "agy_rate_limit")) return payload;
  return {
    ...payload,
    snapshots: payload.snapshots.map((snapshot) => {
      if (snapshot.source !== "agy_rate_limit") return snapshot;
      const mapped = { ...snapshot, source: "claude_api_retry" as const };
      return "snapshot_id" in snapshot && typeof snapshot.snapshot_id === "string"
        ? { ...mapped, snapshot_id: quotaSnapshotIdentity(mapped) }
        : mapped;
    }),
  };
}

/** Apply the same wire compatibility rule to `GET /v2/credential-profiles?snapshot=true`. */
export function forCredentialProfilesQuotaReader(parsed: unknown, optIn: boolean): unknown {
  if (optIn || !parsed || typeof parsed !== "object" || Array.isArray(parsed)) return parsed;
  const record = parsed as Record<string, unknown>;
  const quota = record["quota"];
  if (
    !quota ||
    typeof quota !== "object" ||
    !Array.isArray((quota as { snapshots?: unknown }).snapshots)
  )
    return parsed;
  return {
    ...record,
    quota: forQuotaSourceReader(quota as { snapshots: readonly QuotaSnapshot[] }, false),
  };
}

/** Strict earlier readers keep the exact status shape: without the opt-in, the
 * reason leaves the `status` of a create or update receipt and of every
 * listing, snapshot or resources row. The verdict, source and detail stay. */
export function forProfileReasonReader(parsed: unknown, optIn: boolean): unknown {
  const legacy = (row: unknown): unknown => {
    if (!row || typeof row !== "object" || Array.isArray(row)) return row;
    const status = (row as Record<string, unknown>)["status"];
    if (!status || typeof status !== "object" || !("verification_reason" in status)) return row;
    const { verification_reason: _reason, ...kept } = status as Record<string, unknown>;
    return { ...row, status: kept };
  };
  if (optIn || !parsed || typeof parsed !== "object" || Array.isArray(parsed)) return parsed;
  const record = legacy(parsed) as Record<string, unknown>;
  const profiles = record["profiles"];
  return Array.isArray(profiles) ? { ...record, profiles: profiles.map(legacy) } : record;
}

/** A credential-profile response's view for this request's reader (#793),
 * varying on the reasons opt-in after the given request headers. */
export function profileReasonsView(
  req: IncomingMessage,
  res: ServerResponse,
  ...vary: string[]
): (parsed: unknown) => unknown {
  res.setHeader("Vary", [...vary, CONTROL_PROFILE_REASONS_HEADER].join(", "));
  const optIn = req.headers[CONTROL_PROFILE_REASONS_HEADER] === "1";
  return (parsed) => forProfileReasonReader(parsed, optIn);
}

// Released JSON Schemas close both the snapshot and each harness row. Keep
// the independent profileOrder read and every existing setting on both paths.
const legacySettings = ControlSettingsSnapshot.transform(
  ({ profilePolicySupport: _support, harnesses, ...snapshot }) => ({
    ...snapshot,
    harnesses: Object.fromEntries(
      Object.entries(harnesses).map(
        ([
          id,
          {
            accountPolicies: _accounts,
            prioritizeExpiringBonus: _bonus,
            skipExtraUsage: _extra,
            ...settings
          },
        ]) => [id, settings],
      ),
    ),
  }),
);

// Keep the service boundary independent of the schema package's Zod implementation.
type ResponseParser<T> = { parse(value: unknown): T };

export function settingsResponseSchema(
  req: IncomingMessage,
  res: ServerResponse,
): ResponseParser<ControlSettingsSnapshot> {
  res.appendHeader("Vary", CONTROL_ACCOUNT_POLICY_HEADER);
  return req.headers[CONTROL_ACCOUNT_POLICY_HEADER] === "1"
    ? ControlSettingsSnapshot
    : legacySettings;
}

/** The order and policy have independent opt-ins. Strict readers that already
 * request the order still need their exact pool shape (INV-135). */
export function accountPoolView(
  req: IncomingMessage,
  res: ServerResponse,
): (parsed: unknown) => unknown {
  res.appendHeader("Vary", CONTROL_ACCOUNT_ORDER_HEADER);
  res.appendHeader("Vary", CONTROL_ACCOUNT_POLICY_HEADER);
  const order = req.headers[CONTROL_ACCOUNT_ORDER_HEADER] === "1";
  const policy = req.headers[CONTROL_ACCOUNT_POLICY_HEADER] === "1";
  if (order && policy) return (parsed) => parsed;
  return (parsed) => {
    const response = parsed as { accountPools: ControlHarnessAccountPool[] };
    const accountPools = response.accountPools.map((entry) => {
      const pool = { ...entry };
      if (!order) delete pool.order;
      if (!policy) delete pool.policy;
      return pool;
    });
    return { ...response, accountPools };
  };
}

export function credentialProfilesReadView(
  req: IncomingMessage,
  res: ServerResponse,
  url: URL,
): {
  input: ReturnType<typeof parseCredentialProfilesSnapshotQuery>;
  schema: ResponseParser<ControlCredentialProfilesQueryResponse>;
  transform: (parsed: unknown) => unknown;
} {
  const input = parseCredentialProfilesSnapshotQuery(url);
  const reasons = profileReasonsView(req, res, CONTROL_QUOTA_SOURCES_HEADER);
  const pools = accountPoolView(req, res);
  const limits = input.snapshot ? attachmentInputSchemas(req, res) : undefined;
  const quotaSources = wantsQuotaSources(req);
  return {
    input,
    schema: limits
      ? input.view
        ? limits.resources
        : limits.snapshot
      : ControlCredentialProfilesResponse,
    transform: (parsed: unknown) =>
      pools(reasons(forCredentialProfilesQuotaReader(parsed, quotaSources))),
  };
}

function forAccountResetQuotaReader(
  parsed: ControlAccountResetResponse,
  optIn: boolean,
): ControlAccountResetResponse {
  if (optIn || !parsed.resources) return parsed;
  const resources = forQuotaSourceReader(parsed.resources, false);
  return resources === parsed.resources ? parsed : { ...parsed, resources };
}

/** Opt-in sections of `GET /v2/accounts/routing-evidence`. */
export interface AccountRoutingEvidenceInclude {
  capabilities?: boolean;
  credentialUnusable?: boolean;
  observations?: boolean;
}

export interface AccountCreditRouteServices {
  accountCredits?: (input: {
    client: string;
    model?: string;
  }) => Promise<ControlAccountCreditsResponse>;
  updateAccountCredits?: (
    input: ControlAccountCreditsUpdateRequest,
  ) => Promise<ControlAccountCreditsResponse>;
}

/** Selectors a resources route hands its service beside the request body. */
export interface ResourceRead {
  view?: "resources";
  includeApiKeys?: boolean;
}
/** Negotiated API-key rows: strict clients that omit it keep the account-only resources. */
const INCLUDE_API_KEYS_PARAMETER = queryParam({
  name: "includeApiKeys",
  enum: ["true", "false"],
  description:
    "With a resources view, add API-key rows: each harness's default API-key route (target.profile_id null) and its enabled registered API-key accounts, bound to the key a request would send now. A row read with another key is never shown. Omitted or false preserves account-only resources for strict clients.",
});
const parameters = [
  queryParam({
    name: "view",
    enum: ["resources"],
    description: "Opt in to typed account resources alongside quota.",
  }),
  INCLUDE_API_KEYS_PARAMETER,
  QUOTA_SOURCES_HEADER,
];
const readParameters = [
  ...QUOTA_READ_PARAMETERS,
  queryParam({
    name: "view",
    enum: ["resources", "constraint_freshness", "resources_freshness"],
    description:
      "Opt in to typed resources, per-constraint freshness, or resources_freshness combining both with an explicit availability_scope echo. Omitted preserves the legacy shape. Does not refresh quota.",
  }),
  INCLUDE_API_KEYS_PARAMETER,
  QUOTA_SOURCES_HEADER,
];
export const ACCOUNT_RESOURCE_OPERATION_DRAFTS: OperationDraft[] = [
  {
    method: "GET",
    path: "/v2/account-credits",
    mutability: "read_only",
    requestSchema: null,
    responseSchema: "ControlAccountCreditsResponse",
    responseKind: "json",
    parameters: [
      queryParam({
        name: "client",
        required: true,
        description:
          "Consent namespace for this application: 1–64 lowercase letters, numbers, hyphens or underscores, beginning with a letter or number.",
      }),
      queryParam({
        name: "model",
        description: "Optional exact text model for credit eligibility.",
      }),
    ],
  },
  {
    method: "PATCH",
    path: "/v2/account-credits",
    mutability: "mutating",
    requestSchema: "ControlAccountCreditsUpdateRequest",
    responseSchema: "ControlAccountCreditsResponse",
    responseKind: "json",
  },
  {
    method: "GET",
    path: "/v2/accounts/routing-evidence",
    mutability: "read_only",
    requestSchema: null,
    responseSchema: "ControlAccountRoutingEvidenceResponse",
    responseKind: "json",
    summary:
      "Read live model-scoped refusal marks, temporary capability marks, model-scoped credential refusals, and the durable last-served order; no probe or quota refresh.",
    parameters: [
      queryParam({
        name: "includeCapabilities",
        enum: ["true", "false"],
        description:
          "Add the temporary account x model capability marks (capabilities[]). Omitted or false preserves the legacy response shape for strict clients.",
      }),
      queryParam({
        name: "includeCredentialUnusable",
        enum: ["true", "false"],
        description:
          "Add the registered rows' live model-scoped credential refusals (credentialUnusable[]): dated evidence for one model that never changes the account's status. Omitted or false preserves the earlier response shape for strict clients.",
      }),
      queryParam({
        name: "includeObservations",
        enum: ["true", "false"],
        description:
          "Add live soft overload/server-error ordering observations (overloads[]) and duplicate verified provider account identities (duplicateIdentities[]). Omitted or false preserves the earlier response shape for strict clients.",
      }),
    ],
  },
  {
    method: "GET",
    path: "/v2/credential-profiles",
    mutability: "read_only",
    requestSchema: null,
    responseSchema: "ControlCredentialProfilesQueryResponse",
    responseKind: "json",
    parameters: [
      queryParam({
        name: "view",
        enum: ["resources"],
        description: "Include typed resources in quota; requires snapshot=true.",
      }),
      queryParam({
        name: "snapshot",
        enum: ["true", "false"],
        description: "Return one fresh server-authored Accounts snapshot epoch.",
      }),
      INCLUDE_API_KEYS_PARAMETER,
      QUOTA_SOURCES_HEADER,
      PROFILE_REASONS_HEADER,
      ACCOUNT_ORDER_HEADER,
      ACCOUNT_POLICY_HEADER,
      ATTACHMENT_INPUT_LIMITS_HEADER,
    ],
  },
  {
    method: "GET",
    path: "/v2/quota",
    mutability: "read_only",
    requestSchema: null,
    responseSchema: "ControlQuotaQueryResponse",
    responseKind: "json",
    parameters: readParameters,
  },
  {
    method: "POST",
    path: "/v2/quota",
    mutability: "mutating",
    idempotency: "natural",
    requestSchema: "ControlQuotaRefreshRequest",
    responseSchema: "ControlQuotaQueryResponse",
    responseKind: "json",
    parameters,
  },
  {
    method: "POST",
    path: "/v2/account-resets",
    mutability: "mutating",
    requestSchema: "ControlAccountResetRequest",
    responseSchema: "ControlAccountResetResponse",
    responseKind: "json",
    idempotency: "key_required",
    parameters: [QUOTA_SOURCES_HEADER],
    summary: "Explicitly consume a native account reset and read back its resources.",
  },
  {
    method: "GET",
    path: "/v2/account-resets/:id",
    mutability: "read_only",
    requestSchema: null,
    responseSchema: "ControlAccountResetResponse",
    responseKind: "json",
    parameters: [QUOTA_SOURCES_HEADER],
    summary: "Read a durable account reset receipt.",
  },
];
interface Context {
  services?: Pick<
    NonNullable<DaemonControlApiOptions["services"]>,
    "accountRoutingEvidence" | "quota" | "refreshQuota" | "createAccountReset" | "accountReset"
  > &
    AccountCreditRouteServices;
  readBody: (req: IncomingMessage) => Promise<unknown>;
  json: (res: ServerResponse, status: number, body: unknown) => void;
  requestError: (res: ServerResponse, error: unknown) => void;
}
function required<T>(service: T | undefined): T {
  if (service) return service;
  throw Object.assign(new Error("Account resource service is unavailable"), {
    status: 501,
    code: "not_implemented",
  });
}
export async function handleAccountResourceRoute(
  ctx: Context,
  method: string,
  path: string,
  url: URL,
  req: IncomingMessage,
  res: ServerResponse,
): Promise<boolean> {
  try {
    if (method === "GET" && path === "/account-credits") {
      assertOnlyQueryParams(url, ["client", "model"]);
      const client = AccountCreditClient.parse(singleQuery(url, "client"));
      const model = singleQuery(url, "model");
      if (model !== undefined && !model.trim())
        throw new Error("Account-credit model must not be blank");
      const payload = await required(ctx.services?.accountCredits)({ client, model });
      ctx.json(res, 200, ControlAccountCreditsResponse.parse(payload));
      return true;
    }
    if (method === "PATCH" && path === "/account-credits") {
      assertOnlyQueryParams(url, []);
      const input = ControlAccountCreditsUpdateRequest.parse(await ctx.readBody(req));
      const payload = await required(ctx.services?.updateAccountCredits)(input);
      ctx.json(res, 200, ControlAccountCreditsResponse.parse(payload));
      return true;
    }
    if (method === "GET" && path === "/accounts/routing-evidence") {
      assertOnlyQueryParams(url, [
        "includeCapabilities",
        "includeCredentialUnusable",
        "includeObservations",
      ]);
      const payload = await required(ctx.services?.accountRoutingEvidence)({
        capabilities: optionalBooleanQuery(url, "includeCapabilities") === true,
        credentialUnusable: optionalBooleanQuery(url, "includeCredentialUnusable") === true,
        observations: optionalBooleanQuery(url, "includeObservations") === true,
      });
      ctx.json(res, 200, ControlAccountRoutingEvidenceResponse.parse(payload));
      return true;
    }
    if ((method === "GET" && path === "/quota") || (method === "POST" && path === "/quota")) {
      assertOnlyQueryParams(
        url,
        method === "GET"
          ? ["view", "requestKind", "model", "includeApiKeys"]
          : ["view", "includeApiKeys"],
      );
      const view = method === "GET" ? quotaReadViewQuery(url) : resourceViewQuery(url);
      const includeApiKeys = optionalBooleanQuery(url, "includeApiKeys") === true;
      const input =
        method === "GET"
          ? ControlQuotaReadRequest.parse({
              ...(view ? { view } : {}),
              ...(includeApiKeys ? { includeApiKeys } : {}),
              ...(singleQuery(url, "requestKind") !== undefined
                ? { requestKind: singleQuery(url, "requestKind") }
                : {}),
              ...(singleQuery(url, "model") !== undefined
                ? { model: singleQuery(url, "model") }
                : {}),
            })
          : undefined;
      const schema =
        view === "resources_freshness"
          ? ControlAccountResourcesFreshnessResponse
          : view === "resources"
            ? ControlAccountResourcesResponse
            : view === "constraint_freshness"
              ? ControlQuotaFreshnessResponse
              : ControlQuotaResponse;
      const payload =
        method === "GET"
          ? await required(ctx.services?.quota)(
              input && Object.keys(input).length ? input : undefined,
            )
          : await required(ctx.services?.refreshQuota)({
              ...ControlQuotaRefreshRequest.parse(await ctx.readBody(req)),
              ...(view === "resources" ? { view } : {}),
              ...(includeApiKeys ? { includeApiKeys } : {}),
            });
      res.setHeader("Vary", CONTROL_QUOTA_SOURCES_HEADER);
      ctx.json(res, 200, forQuotaSourceReader(schema.parse(payload), wantsQuotaSources(req)));
      return true;
    }
    if (method === "POST" && path === "/account-resets") {
      const request = ControlAccountResetRequest.parse(await ctx.readBody(req));
      const idempotencyKey = requiredIdempotencyKey(req);
      const payload = await required(ctx.services?.createAccountReset)({
        request,
        idempotencyKey,
        clientId: "control-api",
      });
      res.setHeader("Vary", CONTROL_QUOTA_SOURCES_HEADER);
      ctx.json(
        res,
        200,
        forAccountResetQuotaReader(
          ControlAccountResetResponse.parse(payload),
          wantsQuotaSources(req),
        ),
      );
      return true;
    }
    const accountResetMatch = /^\/account-resets\/([^/]+)$/.exec(path);
    if (method === "GET" && accountResetMatch) {
      const payload = await required(ctx.services?.accountReset)(
        decodeURIComponent(accountResetMatch[1]!),
      );
      res.setHeader("Vary", CONTROL_QUOTA_SOURCES_HEADER);
      ctx.json(
        res,
        200,
        forAccountResetQuotaReader(
          ControlAccountResetResponse.parse(payload),
          wantsQuotaSources(req),
        ),
      );
      return true;
    }
    return false;
  } catch (error) {
    ctx.requestError(res, error);
    return true;
  }
}
