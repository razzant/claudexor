import { ControlHarnessModelsQueryResponse, Id } from "@claudexor/schema";
import { jsonOperation as j } from "./operation-descriptor.js";
import { queryParam } from "./operation-parameters.js";
import { assertOnlyQueryParams, optionalBooleanQuery, singleQuery } from "./query.js";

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
        name: "route",
        enum: ["local_session", "api_key"],
        description:
          "Filter enumerated models to the given credential route (models foreign to the route are hidden).",
      }),
    ],
  },
);

/**
 * The harness models response as a request WITHOUT `includeModelFamilies=true`
 * reads it: the same single catalog observation, with `modelFamilies` removed
 * from every account catalog, so a released strict reader of the account view
 * (whose catalog object rejects unknown keys) parses it unchanged. No second
 * vendor read: families are a projection of the rows already read.
 */
const harnessModelsWithoutFamilies = {
  parse(value: unknown): unknown {
    const parsed = ControlHarnessModelsQueryResponse.parse(value);
    if (!("accounts" in parsed)) return parsed;
    return {
      ...parsed,
      accounts: parsed.accounts.map((account) => {
        if (!account.catalog) return account;
        const { modelFamilies: _families, ...catalog } = account.catalog;
        return { ...account, catalog };
      }),
    };
  },
};

/** The `harnessModels` service input and the response reader for one request. */
export function parseHarnessModelsQuery(
  url: URL,
  harnessId: string,
): {
  input: {
    harnessId: string;
    route?: "local_session" | "api_key";
    view?: "accounts";
    credentialProfileId?: string;
  };
  response: { parse(value: unknown): unknown };
} {
  assertOnlyQueryParams(url, ["route", "view", "credentialProfileId", "includeModelFamilies"]);
  const view = singleQuery(url, "view");
  if (view !== undefined && view !== "accounts") throw new Error("view must be accounts");
  // `modelFamilies` is an opt-in of the account view: a released strict
  // reader of that view (whose catalog object is strict) keeps its shape.
  // Present at all (true or false) it is an account-view parameter, as documented.
  const familiesParam = optionalBooleanQuery(url, "includeModelFamilies");
  if (familiesParam !== undefined && view !== "accounts")
    throw new Error("includeModelFamilies requires view=accounts");
  const families = familiesParam === true;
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
    },
    response: families ? ControlHarnessModelsQueryResponse : harnessModelsWithoutFamilies,
  };
}
