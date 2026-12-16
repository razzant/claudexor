import type { IncomingMessage, ServerResponse } from "node:http";
import { ControlHarnessModelsQueryResponse, Id } from "@claudexor/schema";
import { jsonOperation as j } from "./operation-descriptor.js";
import { queryParam } from "./operation-parameters.js";
import { assertOnlyQueryParams, optionalBooleanQuery, singleQuery } from "./query.js";
import { endedByStop, readLifetime, requestGone, stoppingProblem } from "./request-liveness.js";
import { routeValue, serviceResponse, type RouteStageContext } from "./route-stages.js";

/** `GET /v2/harnesses/:id/models`: one catalog observation, legacy or per account. */
export const HARNESS_MODELS_OPERATION = j(
  "GET",
  "/v2/harnesses/:id/models",
  "read_only",
  null,
  "ControlHarnessModelsQueryResponse",
  {
    parameters: [
      queryParam({
        name: "view",
        enum: ["accounts"],
        description:
          "Opt in to all enabled account catalogs with separate availability and provenance; omission preserves the legacy response.",
      }),
      queryParam({
        name: "credentialProfileId",
        schemaRef: "Id",
        description: "Restrict the accounts view to this exact enabled credential profile.",
      }),
      queryParam({
        name: "includeModelFamilies",
        enum: ["true", "false"],
        description:
          "With view=accounts, add each account catalog's `modelFamilies` (the `family/<key>` selectors its live list offers) from the same catalog read; omitted or false preserves the earlier account-view shape. Rejected without view=accounts.",
      }),
      queryParam({
        name: "includeModelContexts",
        enum: ["true", "false"],
        description:
          "With view=accounts, add each live account catalog's `modelContexts` (the `context/<context>/<level id>` selectors its vendor offers, read separately and only on this request; not vendor-confirmed pairs); absent = not read, [] = read with no offers. Compatible with includeModelFamilies; omitted or false preserves the earlier account-view shape and never waits for that read. Rejected without view=accounts.",
      }),
      queryParam({
        name: "route",
        enum: ["local_session", "api_key"],
        description:
          "Filter enumerated models to the given credential route (models foreign to the route are hidden).",
      }),
    ],
  },
);

/**
 * The harness models response as the request reads it: each opt-in catalog key
 * it did not ask for (`modelFamilies`, `modelContexts`) is removed from every
 * account catalog, so a released strict reader of the account view (whose
 * catalog object rejects unknown keys) parses it unchanged. No second vendor
 * read: families are a projection of the rows already read, and contexts are
 * read only when requested.
 */
function harnessModelsReader(keep: { families: boolean; contexts: boolean }) {
  return {
    parse(value: unknown): unknown {
      const parsed = ControlHarnessModelsQueryResponse.parse(value);
      if (!("accounts" in parsed)) return parsed;
      return {
        ...parsed,
        accounts: parsed.accounts.map((account) => {
          if (!account.catalog) return account;
          const { modelFamilies, modelContexts, ...catalog } = account.catalog;
          const families = keep.families && modelFamilies !== undefined ? { modelFamilies } : {};
          const contexts = keep.contexts && modelContexts !== undefined ? { modelContexts } : {};
          return { ...account, catalog: { ...catalog, ...families, ...contexts } };
        }),
      };
    },
  };
}

interface HarnessModelsRouteContext extends RouteStageContext {
  services?: { harnessModels?: (input: HarnessModelsInput) => Promise<unknown> };
  stopping: AbortSignal;
  json(res: ServerResponse, status: number, body: unknown): void;
}

/** Bind opt-in context reads to their caller and to daemon shutdown. */
export async function serveHarnessModels(
  ctx: HarnessModelsRouteContext,
  req: IncomingMessage,
  res: ServerResponse,
  url: URL,
  encodedHarnessId: string,
): Promise<void> {
  const query = await routeValue(ctx, res, 400, () =>
    parseHarnessModelsQuery(url, decodeURIComponent(encodedHarnessId)),
  );
  if (!query.ok || requestGone(req, res)) return;
  const read = ctx.services?.harnessModels;
  if (!read) {
    return ctx.requestError(
      res,
      Object.assign(new Error("harnessModels service is not configured"), {
        status: 501,
        code: "service_not_configured",
      }),
      500,
    );
  }
  const { input, response } = query.value;
  const lifetime = input.includeModelContexts ? readLifetime(req, res, ctx.stopping) : undefined;
  try {
    lifetime?.signal.throwIfAborted();
    const value = await read(lifetime ? { ...input, signal: lifetime.signal } : input);
    if (!requestGone(req, res))
      serviceResponse(ctx, res, "harnessModels", () => ctx.json(res, 200, response.parse(value)));
  } catch (error) {
    if (!requestGone(req, res))
      ctx.requestError(
        res,
        lifetime && endedByStop(error, ctx.stopping)
          ? stoppingProblem("daemon is stopping; repeat the model catalog read after reconnecting")
          : error,
        500,
      );
  } finally {
    lifetime?.dispose();
  }
}

export interface HarnessModelsInput {
  harnessId: string;
  route?: "local_session" | "api_key";
  view?: "accounts";
  credentialProfileId?: string;
  includeModelContexts?: true;
  /** Internal read lifetime, never a query parameter. */
  signal?: AbortSignal;
}

type CatalogReader = { parse(value: unknown): unknown };

/** The `harnessModels` service input and the response reader for one request. */
function parseHarnessModelsQuery(
  url: URL,
  harnessId: string,
): { input: HarnessModelsInput; response: CatalogReader } {
  assertOnlyQueryParams(url, [
    "route",
    "view",
    "credentialProfileId",
    "includeModelFamilies",
    "includeModelContexts",
  ]);
  const view = singleQuery(url, "view");
  if (view !== undefined && view !== "accounts") throw new Error("view must be accounts");
  // `modelFamilies` is an opt-in of the account view: a released strict
  // reader of that view (whose catalog object is strict) keeps its shape.
  // Present at all (true or false) it is an account-view parameter, as documented.
  const familiesParam = optionalBooleanQuery(url, "includeModelFamilies");
  if (familiesParam !== undefined && view !== "accounts")
    throw new Error("includeModelFamilies requires view=accounts");
  const families = familiesParam === true;
  const contextsParam = optionalBooleanQuery(url, "includeModelContexts");
  if (contextsParam !== undefined && view !== "accounts")
    throw new Error("includeModelContexts requires view=accounts");
  const contexts = contextsParam === true;
  const profile = singleQuery(url, "credentialProfileId");
  if (profile !== undefined && view !== "accounts")
    throw new Error("credentialProfileId requires view=accounts");
  const route = url.searchParams.get("route");
  if (route !== null && route !== "local_session" && route !== "api_key") {
    throw new Error("route must be exactly local_session or api_key");
  }
  return {
    input: {
      harnessId,
      ...(route ? { route } : {}),
      ...(view ? { view } : {}),
      ...(profile !== undefined ? { credentialProfileId: Id.parse(profile) } : {}),
      ...(contexts ? { includeModelContexts: true as const } : {}),
    },
    response:
      families && contexts
        ? ControlHarnessModelsQueryResponse
        : harnessModelsReader({ families, contexts }),
  };
}
