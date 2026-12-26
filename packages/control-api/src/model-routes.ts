import type { IncomingMessage, ServerResponse } from "node:http";
import {
  ControlModelSourcesResponse,
  ControlModelSourcesAccountsResponse,
  ControlModelCatalogResponse,
  ControlModelAccountCatalogResponse,
  ModelCallRequest,
  ControlModelOperationCreateRequest,
  ControlModelOperationDetail,
  ControlModelOperationAckRequest,
  ControlModelOperationControlRequest,
  AccountCreditClient,
  Id,
  ModelOperationRequestKind,
  type ModelCatalogEntry,
  type ModelPayloadRef,
  type CancelReasonCode,
  type ModelOperationRequestKind as RequestKind,
  type CreditApproval,
} from "@claudexor/schema";
import type { OperationDraft } from "./operation-draft.js";
import { queryParam } from "./operation-parameters.js";
import {
  ACCOUNT_CREDITS_HEADER,
  ACCOUNT_CREDITS_HEADER_PARAM,
  readsAccountCredits,
} from "./account-credits-read.js";
import { assertOnlyQueryParams, optionalBooleanQuery, singleQuery } from "./query.js";
import { requiredIdempotencyKey } from "./run-start.js";
import { routeValue, serviceResponse } from "./route-stages.js";
import { readLifetime } from "./request-liveness.js";
import { writeBinaryResponse } from "./binary-response.js";
import type { ResourceRouteContext } from "./resource-routes.js";

/** Model operations are commands, not Agent Runs. No tool execution or conversation state. */
export interface ModelRouteServices {
  modelSources(view?: "accounts"): Promise<unknown>;
  modelCatalog(
    source: string,
    credentialProfileId?: string,
    requestedModel?: string,
    includeAdmission?: boolean,
    signal?: AbortSignal,
    /** Client whose enabled credit consents allow a read-only discovery past spent subscriptions. */
    creditClient?: string,
  ): Promise<unknown>;
  modelAccountCatalog(
    source: string,
    credentialProfileId?: string,
    signal?: AbortSignal,
  ): Promise<unknown>;
  createModelOperation(
    request: ModelPayloadRef,
    idempotencyKey: string,
    captureFailureEvidence?: boolean,
    captureEffortEvidence?: boolean,
    requestKind?: RequestKind,
    captureRoutingEvidence?: boolean,
    typedRefusals?: boolean,
    creditApproval?: CreditApproval,
    includeModelLimits?: boolean,
  ): Promise<unknown>;
  lookupModelOperation: ModelRouteServices["createModelOperation"];
  getModelOperation(id: string, includePreparation?: boolean): Promise<unknown>;
  readModelResult(id: string): Promise<{ bytes: Buffer; sha256: string }>;
  acknowledgeModelResult(id: string, sha256: string): Promise<unknown>;
  cancelModelOperation(id: string, reason?: CancelReasonCode): Promise<unknown>;
}

type Context = Omit<ResourceRouteContext, "services"> & { services?: Partial<ModelRouteServices> };

export async function handleModelRoute(
  ctx: Context,
  method: string,
  path: string,
  req: IncomingMessage,
  res: ServerResponse,
): Promise<boolean> {
  const services = ctx.services;
  if (method === "GET" && path === "/model-sources") {
    if (!services?.modelSources) return false;
    const input = await routeValue(ctx, res, 400, () => {
      const query = new URL(req.url ?? "/", "http://localhost");
      assertOnlyQueryParams(query, ["view", "includeInputClasses"]);
      const view = catalogView(query);
      const inputClasses = optionalBooleanQuery(query, "includeInputClasses") === true;
      if (inputClasses && view !== "accounts")
        throw new Error("includeInputClasses requires view=accounts");
      return { view, inputClasses };
    });
    if (!input.ok) return true;
    const value = await routeValue(ctx, res, 500, () =>
      input.value.view === "accounts"
        ? services.modelSources!("accounts")
        : services.modelSources!(),
    );
    if (!value.ok) return true;
    return serviceResponse(ctx, res, "modelSources", () => {
      if (input.value.view !== "accounts")
        return ctx.json(res, 200, ControlModelSourcesResponse.parse(value.value));
      const { sources } = ControlModelSourcesAccountsResponse.parse(value.value);
      return ctx.json(res, 200, {
        sources: input.value.inputClasses
          ? sources
          : sources.map(({ inputClasses: _, ...row }) => row),
      });
    });
  }
  const catalogMatch = /^\/model-sources\/([^/]+)\/models$/.exec(path);
  if (method === "GET" && catalogMatch) {
    const input = await routeValue(ctx, res, 400, () => {
      const query = new URL(req.url ?? "/", "http://localhost");
      assertOnlyQueryParams(query, [
        "credentialProfileId",
        "requestedModel",
        "view",
        "includeAdmission",
        "creditClient",
        "includeModelLimits",
      ]);
      const profile = singleQuery(query, "credentialProfileId");
      const model = singleQuery(query, "requestedModel");
      const view = catalogView(query);
      const admission = optionalBooleanQuery(query, "includeAdmission") === true;
      const creditClient = singleQuery(query, "creditClient");
      if (creditClient !== undefined && (model === undefined || view === "accounts"))
        throw new Error("creditClient requires requestedModel and selected-account discovery");
      if (admission && (model === undefined || view === "accounts"))
        throw new Error("includeAdmission requires requestedModel and selected-account discovery");
      if (view === "accounts" && model !== undefined)
        throw new Error("requestedModel is only valid for selected-account discovery");
      return {
        source: Id.parse(decodeURIComponent(catalogMatch[1]!)),
        profile: profile === undefined ? undefined : Id.parse(profile),
        model: model === undefined ? undefined : ModelCallRequest.shape.model.parse(model),
        view,
        admission,
        limits: optionalBooleanQuery(query, "includeModelLimits") === true,
        creditClient:
          creditClient === undefined ? undefined : AccountCreditClient.parse(creditClient),
      };
    });
    if (!input.ok) return true;
    if (input.value.view === "accounts" ? !services?.modelAccountCatalog : !services?.modelCatalog)
      return false;
    const lifetime = readLifetime(req, res);
    try {
      const value = await routeValue(ctx, res, 500, () => {
        const { source, profile, model, admission, view, creditClient } = input.value;
        if (view === "accounts")
          return services!.modelAccountCatalog!(source, profile, lifetime.signal);
        const args: Parameters<ModelRouteServices["modelCatalog"]> = [
          source,
          profile,
          model,
          admission,
          lifetime.signal,
        ];
        if (creditClient !== undefined) args.push(creditClient);
        return services!.modelCatalog!(...args);
      });
      if (!value.ok) return true;
      return serviceResponse(ctx, res, "modelCatalog", () =>
        ctx.json(
          res,
          200,
          input.value.view === "accounts"
            ? publicModelAccountCatalog(value.value, input.value.limits)
            : legacyModelCatalog(
                value.value,
                input.value.limits,
                input.value.admission ? input.value.model : undefined,
              ),
        ),
      );
    } finally {
      lifetime.dispose();
    }
  }

  if (method === "POST" && path === "/model-operations")
    return handleModelOperationPost(ctx, req, res, "createModelOperation");
  if (method === "POST" && path === "/model-operations/lookup")
    return handleModelOperationPost(ctx, req, res, "lookupModelOperation");
  const detailMatch = /^\/model-operations\/([^/]+)$/.exec(path);
  const resultMatch = /^\/model-operations\/([^/]+)\/result$/.exec(path);
  const ackMatch = /^\/model-operations\/([^/]+)\/ack$/.exec(path);
  const controlMatch = /^\/model-operations\/([^/]+)\/control$/.exec(path);
  let action: "get" | "result" | "ack" | "control";
  let encodedId: string;
  if (method === "GET" && detailMatch) {
    if (!services?.getModelOperation) return false;
    action = "get";
    encodedId = detailMatch[1]!;
  } else if (method === "GET" && resultMatch) {
    if (!services?.readModelResult) return false;
    action = "result";
    encodedId = resultMatch[1]!;
  } else if (method === "POST" && ackMatch) {
    if (!services?.acknowledgeModelResult) return false;
    action = "ack";
    encodedId = ackMatch[1]!;
  } else if (method === "POST" && controlMatch) {
    if (!services?.cancelModelOperation) return false;
    action = "control";
    encodedId = controlMatch[1]!;
  } else return false;
  const id = await routeValue(ctx, res, 400, () => Id.parse(decodeURIComponent(encodedId)));
  if (!id.ok) return true;
  if (action === "result") {
    const value = await routeValue(ctx, res, 500, () => services!.readModelResult!(id.value));
    if (!value.ok) return true;
    // Exact model bytes, not the redacted/bounded Agent artifact projection.
    // Reading never acknowledges delivery: only the caller can accept custody.
    return serviceResponse(ctx, res, "readModelResult", () => {
      const digest = ControlModelOperationAckRequest.parse({ sha256: value.value.sha256 }).sha256;
      res.setHeader("ETag", `"${digest}"`);
      writeBinaryResponse(
        res,
        200,
        value.value.bytes,
        "application/json; charset=utf-8",
        "model-result.json",
      );
    });
  }
  const timing = await routeValue(
    ctx,
    res,
    400,
    () =>
      action === "get" &&
      optionalBooleanQuery(new URL(req.url ?? "/", "http://localhost"), "includePreparation") ===
        true,
  );
  if (!timing.ok) return true;
  const input = await routeValue(ctx, res, 400, async () =>
    action === "ack"
      ? ControlModelOperationAckRequest.parse(await ctx.readBody(req))
      : action === "control"
        ? ControlModelOperationControlRequest.parse(await ctx.readBody(req))
        : null,
  );
  if (!input.ok) return true;
  const value = await routeValue(ctx, res, 500, () => {
    if (input.value && "sha256" in input.value)
      return services!.acknowledgeModelResult!(id.value, input.value.sha256);
    if (input.value && "action" in input.value)
      return services!.cancelModelOperation!(id.value, input.value.reasonCode);
    return timing.value
      ? services!.getModelOperation!(id.value, true)
      : services!.getModelOperation!(id.value);
  });
  if (!value.ok) return true;
  return serviceResponse(ctx, res, "modelOperation", () => {
    res.appendHeader("Vary", ACCOUNT_CREDITS_HEADER);
    return ctx.json(res, 200, publicModelOperation(value.value, timing.value, req));
  });
}

async function handleModelOperationPost(
  ctx: Context,
  req: IncomingMessage,
  res: ServerResponse,
  operation: "createModelOperation" | "lookupModelOperation",
): Promise<boolean> {
  const services = ctx.services;
  if (!services?.[operation]) return false;
  const input = await routeValue(ctx, res, 400, async () => {
    const query = new URL(req.url ?? "/", "http://localhost");
    const kind = singleQuery(query, "requestKind");
    const requestKind = kind === undefined ? undefined : ModelOperationRequestKind.parse(kind);
    const effort = optionalBooleanQuery(query, "captureEffortEvidence");
    const capture = optionalBooleanQuery(query, "captureFailureEvidence");
    const routing = optionalBooleanQuery(query, "captureRoutingEvidence");
    const typedRefusals = optionalBooleanQuery(query, "typedRefusals");
    const limits = optionalBooleanQuery(query, "includeModelLimits");
    if (requestKind !== undefined && (effort || capture || routing || typedRefusals || limits))
      throw new Error(
        "requestKind=image cannot be combined with captureEffortEvidence, captureFailureEvidence, captureRoutingEvidence, typedRefusals or includeModelLimits",
      );
    const key = requiredIdempotencyKey(req);
    const { request, creditApproval } = ControlModelOperationCreateRequest.parse(
      await ctx.readBody(req),
    );
    if (requestKind !== undefined && creditApproval)
      throw Object.assign(new Error("Credit approval requires a text request"), {
        code: "unsupported_parameter",
        status: 400,
      });
    const args: Parameters<ModelRouteServices["createModelOperation"]> = [
      request,
      key,
      capture || undefined,
      effort || undefined,
      requestKind,
      routing || undefined,
      typedRefusals || undefined,
      creditApproval,
      limits || undefined,
    ];
    // Preserve the legacy service call when a caller omits or disables an option.
    while (args.at(-1) === undefined) args.pop();
    return args;
  });
  if (!input.ok) return true;
  const value = await routeValue(ctx, res, 500, () => services[operation]!(...input.value));
  if (!value.ok) return true;
  return serviceResponse(ctx, res, operation, () => {
    res.appendHeader("Vary", ACCOUNT_CREDITS_HEADER);
    const status = operation === "lookupModelOperation" ? 200 : 202;
    return ctx.json(res, status, publicModelOperation(value.value, false, req));
  });
}

/** Older strict clients keep their operation DTO; durable receipts always keep
 * timings, and a diagnostic GET can explicitly request the additive field. */
function publicModelOperation(value: unknown, includePreparation: boolean, req: IncomingMessage) {
  const detail = ControlModelOperationDetail.parse(value);
  if (!includePreparation) delete detail.preparation;
  // An admission rides every stored dispatch state, failed and recovered ones
  // included; only an opted-in reader sees it.
  if (!readsAccountCredits(req)) {
    const { creditAdmission: _creditAdmission, ...legacyDispatch } = detail.dispatch;
    detail.dispatch = legacyDispatch;
  }
  return detail;
}

function catalogView(query: URL): "accounts" | undefined {
  const view = singleQuery(query, "view");
  if (view !== undefined && view !== "accounts") throw new Error("view must be accounts");
  return view;
}

/** The pre-negotiation shape of `GET /model-sources/:id/models`: a legacy client
 * keeps its strict schema, so everything the account view carries beyond it —
 * `processing` and effort verification per row, declared client version per catalog — are stripped
 * here and only here. */
function legacyModelCatalog(value: unknown, includeModelLimits: boolean, requestedModel?: string) {
  // capabilityFingerprint is a daemon-internal invalidation token, never public.
  const {
    clientVersion,
    clientVersionSource,
    admission,
    capabilityFingerprint: _capability,
    ...catalog
  } = ControlModelCatalogResponse.parse(value);
  if (requestedModel !== undefined && admission?.requestedModel !== requestedModel)
    throw new Error("Model admission does not identify the requested model");
  return {
    ...catalog,
    ...(requestedModel === undefined ? {} : { admission, clientVersion, clientVersionSource }),
    models: catalog.models.map(
      ({
        processing: _processing,
        reasoningEffortsVerified: _effortVerified,
        reasoningEffortPreferenceOrder: _preferenceOrder,
        ...model
      }) => (includeModelLimits ? model : withoutObservedLimits(model)),
    ),
  };
}

/** Limits repeated from an earlier result are numbers this read did not state.
 * A client that did not ask for them gets neither the key nor the numbers. */
function withoutObservedLimits<T extends Pick<ModelCatalogEntry, "limitsObservation">>(model: T) {
  const { limitsObservation, ...entry } = model;
  return limitsObservation ? { ...entry, contextWindow: null, maxOutputTokens: null } : entry;
}

/** Preference order is operation-local adaptation evidence, not a new public
 * catalog field. Preserve the negotiated account shape as well as the legacy one. */
function publicModelAccountCatalog(value: unknown, includeModelLimits: boolean) {
  const view = ControlModelAccountCatalogResponse.parse(value);
  return {
    ...view,
    accounts: view.accounts.map(({ catalog, ...account }) => ({
      ...account,
      catalog: catalog && {
        ...withoutCapabilityFingerprint(catalog),
        models: catalog.models.map(
          ({ reasoningEffortPreferenceOrder: _preferenceOrder, ...model }) =>
            includeModelLimits ? model : withoutObservedLimits(model),
        ),
      },
    })),
  };
}

/** The daemon-internal capability token stays inside the engine. */
function withoutCapabilityFingerprint<T extends { capabilityFingerprint?: string }>(
  catalog: T,
): Omit<T, "capabilityFingerprint"> {
  const { capabilityFingerprint: _capability, ...rest } = catalog;
  return rest;
}

const MODEL_OPERATION_POST = {
  method: "POST",
  requestSchema: "ControlModelOperationCreateRequest",
  responseSchema: "ControlModelOperationDetail",
  responseKind: "json",
  idempotency: "key_required",
  parameters: [
    queryParam({
      name: "requestKind",
      enum: ["image"],
      description:
        "Select ImageCallRequest for the uploaded model-purpose JSON payload and ImageCallResult for the result bytes (generated payload schemas, not the query value). Omitted keeps ModelCallRequest/ModelCallResult byte-for-byte. Bound to idempotency. Only text operations support evidence capture, typed refusals and model limits. Absent from this descriptor means the engine has no image operations.",
    }),
    queryParam({
      name: "captureEffortEvidence",
      enum: ["true", "false"],
      description:
        "Retain typed effort preparation and observation evidence in the private result. Omitted or false preserves the legacy result shape; the choice is bound to idempotency.",
    }),
    queryParam({
      name: "captureFailureEvidence",
      enum: ["true", "false"],
      description:
        "Retain exact failed-response bytes and exception details in the private result. Omitted or false preserves the legacy result shape.",
    }),
    queryParam({
      name: "captureRoutingEvidence",
      enum: ["true", "false"],
      description:
        "Attach account-routing evidence (selection reason, differential outcome, pool events) to the result, receipt and detail. Omitted or false preserves the legacy shapes for strict clients; the choice is bound to idempotency. Capability refusal facts in problem.context are not gated.",
    }),
    queryParam({
      name: "typedRefusals",
      enum: ["true", "false"],
      description:
        "For text operations, report a failed Codex cyber_policy response as provider_content_refused with retryable=false. Assistant content containing a refusal preserves ordered {type:'text',text} and {type:'refusal',refusal} parts. Omitted or false keeps the legacy result shape. Bound to idempotency and independent of captureFailureEvidence.",
    }),
    queryParam({
      name: "includeModelLimits",
      enum: ["true", "false"],
      description:
        "For text operations, keep modelLimits (the context window and output limit the source stated for the answering model) in the result. Omitted or false publishes the earlier strict result shape without that key. Bound to idempotency.",
    }),
    ACCOUNT_CREDITS_HEADER_PARAM,
  ],
} satisfies Omit<OperationDraft, "path" | "mutability">;

/** Kept alongside the actual route contract; the common catalog projects IDs and auth. */
export const MODEL_OPERATION_DRAFTS: OperationDraft[] = [
  {
    method: "GET",
    path: "/v2/model-sources",
    mutability: "read_only",
    requestSchema: null,
    responseSchema: "ControlModelSourcesQueryResponse",
    responseKind: "json",
    summary: "List raw model transports, independent of agent harnesses.",
    parameters: [
      queryParam({
        name: "view",
        enum: ["accounts"],
        description:
          "Opt in to account catalog and processing transport capabilities; omitted preserves the legacy source shape.",
      }),
      queryParam({
        name: "includeInputClasses",
        enum: ["true", "false"],
        description:
          "With view=accounts, include on every source the inline input classes (MIME, decoded bytes per block, blocks per request including history, roles) its raw model adapter verifies and forwards. Transport only, not model or account entitlement. Omitted or false preserves the existing source shape. An engine listing this parameter also accepts ModelCallRequest.inputRequirements, which must be proved on the selected account's fresh catalog before generation.",
      }),
    ],
  },
  {
    method: "GET",
    path: "/v2/model-sources/:id/models",
    mutability: "read_only",
    requestSchema: null,
    responseSchema: "ControlModelCatalogQueryResponse",
    responseKind: "json",
    summary: "Read a selected account's raw model catalog and context evidence.",
    parameters: [
      queryParam({
        name: "view",
        enum: ["accounts"],
        description:
          "Enumerate every enabled account's separate inventory and availability; omitted selects one account using the inference pool criteria. Account view cannot be combined with requestedModel.",
      }),
      queryParam({
        name: "credentialProfileId",
        description: "Pin a managed profile; omitted selects the engine's Auto account.",
      }),
      queryParam({
        name: "includeAdmission",
        enum: ["true", "false"],
        description:
          "With requestedModel, include exact-model account admission and the source inventory-absence policy, plus declared client version. Omitted or false preserves the legacy shape; cannot combine with account view. Admission is not generation proof.",
      }),
      queryParam({
        name: "requestedModel",
        schemaRef: "ModelCallRequest#/properties/model",
        description:
          "Select one account through this model's authentication, quota and source inventory policy; omitted discovers without a model constraint.",
      }),
      queryParam({
        name: "creditClient",
        schemaRef: "CreditApproval#/properties/client",
        description:
          "With requestedModel, select using this client's credit consent after ordinary subscriptions. Admits a catalog read, never a generation; cannot combine with account view.",
      }),
      queryParam({
        name: "includeModelLimits",
        enum: ["true", "false"],
        description:
          "In either view, include the limits this account's last result stated for a listed model, each marked with limitsObservation. Omitted or false reports those numbers as null and omits the mark, whatever includeAdmission says.",
      }),
    ],
  },
  {
    ...MODEL_OPERATION_POST,
    path: "/v2/model-operations",
    mutability: "mutating",
    summary: "Accept one idempotent model generation or Claude Code launch without an agent run.",
    completion: "durable_handle",
  },
  {
    ...MODEL_OPERATION_POST,
    path: "/v2/model-operations/lookup",
    mutability: "read_only",
    summary: "Read an accepted model operation using its original create identity; never enqueue.",
  },
  {
    method: "GET",
    path: "/v2/model-operations/:id",
    mutability: "read_only",
    requestSchema: null,
    responseSchema: "ControlModelOperationDetail",
    responseKind: "json",
    summary: "Inspect dispatch, outcome and response custody for the same operation.",
    parameters: [
      queryParam({
        name: "includePreparation",
        enum: ["true", "false"],
        description:
          "Include recorded pre-dispatch step and process timings. Omitted or false preserves the earlier strict operation shape.",
      }),
      ACCOUNT_CREDITS_HEADER_PARAM,
    ],
  },
  {
    method: "GET",
    path: "/v2/model-operations/:id/result",
    mutability: "read_only",
    requestSchema: null,
    responseSchema: null,
    responseKind: "binary",
    summary: "Read exact model response bytes without acknowledging delivery.",
  },
  {
    method: "POST",
    path: "/v2/model-operations/:id/ack",
    mutability: "mutating",
    requestSchema: "ControlModelOperationAckRequest",
    responseSchema: "ControlModelOperationDetail",
    responseKind: "json",
    summary: "Acknowledge the exact result digest and release temporary model bytes.",
    parameters: [ACCOUNT_CREDITS_HEADER_PARAM],
    idempotency: "natural",
  },
  {
    method: "POST",
    path: "/v2/model-operations/:id/control",
    mutability: "mutating",
    requestSchema: "ControlModelOperationControlRequest",
    responseSchema: "ControlModelOperationDetail",
    responseKind: "json",
    summary: "Cancel an existing model operation; settled results remain settled.",
    parameters: [ACCOUNT_CREDITS_HEADER_PARAM],
    idempotency: "natural",
  },
];
