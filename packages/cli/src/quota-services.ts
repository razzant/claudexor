/** /v2/quota control services over the daemon's QuotaRegistry. */
import type { QuotaRegistry } from "@claudexor/daemon";
import { profileHeadroomBreach, profileQuotaBlock } from "@claudexor/orchestrator";
import {
  ControlQuotaFreshnessResponse,
  ControlAccountResourcesFreshnessResponse,
  ControlQuotaReadRequest,
  ControlQuotaRefreshRequest,
  accountResourceSourceHarnesses,
  emptyResourceFacet,
  quotaSnapshotIdentity,
  withQuotaAvailability,
  type ControlQuotaResponse,
  type ControlAccountResourcesResponse,
  type AccountResourceSnapshot,
  type AccountResourceTarget,
  type QuotaAdmissionSnapshot,
} from "@claudexor/schema";
import { accountManagementTarget } from "./account-management.js";
import { openRouterKeyCredentials } from "./openrouter-key-source.js";

type AvailabilityScope = Pick<ControlQuotaRefreshRequest, "requestKind" | "model"> & {
  admission?: readonly QuotaAdmissionSnapshot[];
};
type KeyBinding = { target: AccountResourceTarget; fingerprint: string };

/** Project undated Codex text blocks from admission evidence. Neither the
 * measurements nor the generic clock-based availability rule change. */
function projectedQuota(
  response: ControlQuotaResponse,
  { admission = [], ...scope }: AvailabilityScope,
): ControlQuotaResponse {
  const now = response.refreshed_at ? new Date(response.refreshed_at) : new Date();
  const quota = withQuotaAvailability(response, { ...scope, now });
  if (scope.requestKind === "image") return quota;
  const bySnapshot = new Map(admission.map((row) => [quotaSnapshotIdentity(row), row]));
  return {
    ...quota,
    snapshots: quota.snapshots.map((row) => {
      const { harness, credential_route, subject_id } = row.subject;
      if (
        row.availability?.state !== "available" ||
        harness !== "codex" ||
        credential_route !== "vendor_native" ||
        subject_id === null
      )
        return row;
      const evidence = bySnapshot.get(row.snapshot_id ?? "");
      if (!evidence) return row;
      const model = scope.model ?? null;
      const breach = profileHeadroomBreach(
        [evidence],
        harness,
        subject_id,
        1,
        model,
        "text",
        now.getTime(),
      );
      const spentWindow = breach?.resets_at === null ? breach.constraint_id : null;
      if (!evidence.includedUsageDenied && !spentWindow) return row;
      // A dated block or independent usage refusal already has its own row.
      // Keep the explicit included-use denial only on the snapshot that carries it.
      const block = profileQuotaBlock(
        admission,
        harness,
        subject_id,
        "local_session",
        model,
        now,
        "text",
      );
      const constraintId = !block
        ? spentWindow
        : evidence.includedUsageDenied &&
            block.kind === "exhausted" &&
            block.reopening === "unknown"
          ? block.constraint_id
          : null;
      return constraintId
        ? {
            ...row,
            availability: {
              ...row.availability,
              state: "exhausted",
              blocking_constraints: [constraintId],
              resets_at: null,
            },
          }
        : row;
    }),
  };
}

const API_KEY_HARNESSES = accountResourceSourceHarnesses("api_key");
const targetKey = (target: AccountResourceTarget) =>
  JSON.stringify([target.harness, target.profile_id]);
const currentKeyBindings = (): KeyBinding[] =>
  openRouterKeyCredentials().map(({ target, fingerprint }) => ({ target, fingerprint }));

/** Account rows publish as before. API-key rows reach only a client that
 * negotiated includeApiKeys, one per key a request can send now: a row read
 * with another key (replaced or removed) never stands for the current one, and
 * a key not read yet appears with every facet unknown. */
export function publishedResources(
  rows: readonly AccountResourceSnapshot[],
  includeApiKeys = false,
  bindings: () => readonly KeyBinding[] = currentKeyBindings,
): AccountResourceSnapshot[] {
  const accounts = rows.filter((row) => !API_KEY_HARNESSES.has(row.target.harness));
  if (!includeApiKeys) return accounts;
  const stored = new Map(
    rows
      .filter((row) => API_KEY_HARNESSES.has(row.target.harness))
      .map((row) => [targetKey(row.target), row]),
  );
  return [
    ...accounts,
    ...bindings().map(({ target, fingerprint }) => {
      const row = stored.get(targetKey(target));
      return row?.credential_fingerprint === fingerprint
        ? row
        : {
            target,
            credential_fingerprint: fingerprint,
            balances: emptyResourceFacet(),
            spending: emptyResourceFacet(),
            resets: emptyResourceFacet(),
            diagnostics: emptyResourceFacet(),
          };
    }),
  ];
}

export function accountResourcesResponse(
  registry: QuotaRegistry,
  response: ControlQuotaResponse = registry.read(),
  resources: AccountResourceSnapshot[] = registry.readResources(),
  scope: AvailabilityScope = {},
  includeApiKeys = false,
): ControlAccountResourcesResponse {
  return {
    ...projectedQuota(response, scope),
    resources: publishedResources(resources, includeApiKeys),
  };
}

/** An exact refresh names a managed account, or, for a client that negotiated
 * includeApiKeys, one of the API keys a request can send now. */
function validateRefreshTarget(target: AccountResourceTarget, includeApiKeys: boolean): void {
  if (includeApiKeys && API_KEY_HARNESSES.has(target.harness)) {
    if (currentKeyBindings().some((binding) => targetKey(binding.target) === targetKey(target)))
      return;
    throw Object.assign(new Error("No API key is configured for this resource target"), {
      status: 404,
      code: "credential_profile_not_found",
    });
  }
  if (target.profile_id === null)
    throw Object.assign(
      new Error(
        "A null profile_id names a default API-key route; it requires includeApiKeys=true on a harness with an API-key resource source",
      ),
      { status: 400, code: "invalid_request" },
    );
  accountManagementTarget({ harness: target.harness, profile_id: target.profile_id });
}

type DecoratedSnapshot = ControlQuotaResponse["snapshots"][number];

/** The historical Codex reset-credit label and the resets facet it came from. */
function resetCreditLabel(
  resources: readonly AccountResourceSnapshot[],
  snapshot: DecoratedSnapshot,
) {
  const row = resources.find(
    (row) =>
      row.target.harness === snapshot.subject.harness &&
      row.target.profile_id === snapshot.subject.subject_id,
  );
  const count = row?.resets.value?.find((offer) => offer.id === "codex_granted")?.available_count;
  return row && typeof count === "number" && count > 0 && snapshot.source === "codex_app_server"
    ? {
        facet: row.resets,
        constraint: {
          id: "reset_credits",
          label: `${count} reset credit${count === 1 ? "" : "s"} available`,
          used_ratio: null,
          window_seconds: null,
          resets_at: null,
          cooldown_until: null,
        },
      }
    : null;
}

function withResetCreditLabel<T extends object>(snapshot: DecoratedSnapshot, label: T) {
  return {
    ...snapshot,
    constraints: [
      ...snapshot.constraints.filter((constraint) => constraint.id !== "reset_credits"),
      label,
    ],
  };
}

/** Compatibility text belongs at the wire boundary, never in canonical quota
 * evidence or admission. The resources-only view keeps its existing semantics. */
export function legacyQuotaResponse(
  registry: QuotaRegistry,
  response: ControlQuotaResponse,
  resources = registry.readResources?.() ?? [],
  scope: AvailabilityScope = {},
): ControlQuotaResponse {
  const decorated = projectedQuota(response, scope);
  return {
    ...decorated,
    snapshots: decorated.snapshots.map((snapshot) => {
      const credits = resetCreditLabel(resources, snapshot);
      return credits ? withResetCreditLabel(snapshot, credits.constraint) : snapshot;
    }),
  };
}

/** Opt-in display read: the legacy shape plus each window's own freshness.
 * The compatibility label is not a quota window: it carries the freshness of
 * the resets facet its count came from, never fresher than an unknown snapshot. */
export function constraintFreshnessQuotaResponse(
  registry: QuotaRegistry,
  scope: AvailabilityScope = {},
  resources = registry.readResources?.() ?? [],
): ControlQuotaFreshnessResponse {
  const decorated = projectedQuota(registry.readConstraintFreshness(), scope);
  return ControlQuotaFreshnessResponse.parse({
    ...decorated,
    snapshots: decorated.snapshots.map((snapshot) => {
      const credits = resetCreditLabel(resources, snapshot);
      return credits
        ? withResetCreditLabel(snapshot, {
            ...credits.constraint,
            freshness: snapshot.freshness === "unknown" ? "unknown" : credits.facet.freshness,
          })
        : snapshot;
    }),
  });
}

/** Bind GET/POST /v2/quota to the registry. Both routes decorate each snapshot
 * with the derived model-aware availability projection at the response
 * boundary; the registry's own read()/journal/projection-signature stay
 * byte-identical. The atomic Accounts response uses the same decorator at its
 * own boundary. POST accepts an optional model to compute state against. */
export function quotaControlServices(quotaRegistry: () => QuotaRegistry) {
  return {
    quota: async (input?: ControlQuotaReadRequest) => {
      const { view, includeApiKeys, ...request } = ControlQuotaReadRequest.parse(input ?? {});
      if (includeApiKeys && view !== "resources" && view !== "resources_freshness")
        throw Object.assign(
          new Error("includeApiKeys requires view=resources or view=resources_freshness"),
          { status: 400, code: "invalid_request" },
        );
      const registry = quotaRegistry();
      const scope: AvailabilityScope = {
        ...request,
        admission: registry.readAdmission().snapshots,
      };
      if (view === "resources_freshness") {
        const resources = registry.readResources();
        const response = constraintFreshnessQuotaResponse(registry, scope, resources);
        return ControlAccountResourcesFreshnessResponse.parse({
          ...response,
          resources: publishedResources(resources, includeApiKeys),
          availability_scope: {
            basis: "quota_block",
            model: scope.model ?? null,
            requestKind: scope.requestKind ?? "text",
          },
        });
      }
      if (view === "resources")
        return accountResourcesResponse(
          registry,
          registry.read(),
          registry.readResources(),
          scope,
          includeApiKeys,
        );
      if (view === "constraint_freshness") return constraintFreshnessQuotaResponse(registry, scope);
      return legacyQuotaResponse(registry, registry.read(), undefined, scope);
    },
    refreshQuota: async (
      input?: ControlQuotaRefreshRequest & { view?: "resources"; includeApiKeys?: boolean },
    ) => {
      const { view, includeApiKeys = false, ...body } = input ?? {};
      if (includeApiKeys && view !== "resources")
        throw Object.assign(new Error("includeApiKeys requires view=resources"), {
          status: 400,
          code: "invalid_request",
        });
      const request = ControlQuotaRefreshRequest.parse(body);
      if (request.target) validateRefreshTarget(request.target, includeApiKeys);
      const registry = quotaRegistry();
      const { response, resources, admission } = await registry.refreshWithCursor(request.target);
      const scope: AvailabilityScope = { ...request, admission: admission.snapshots };
      return view === "resources"
        ? accountResourcesResponse(registry, response, resources, scope, includeApiKeys)
        : legacyQuotaResponse(registry, response, resources, scope);
    },
  };
}
