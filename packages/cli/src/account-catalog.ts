import {
  credentialProfilePolicyState,
  type DiagnosticGeneration,
  type HarnessAdapter,
} from "@claudexor/core";
import {
  AccountRules,
  composeCredentialProfileEvidence,
  applicableCredentialUnusable,
  profileQuotaBlock,
  profileStatusAdmits,
  resolveCredentialProfile,
  type VendorQuotaObservations,
} from "@claudexor/orchestrator";
import {
  ControlProblem,
  REOPENING_UNKNOWN_REFUSAL_CODE,
  isUnsupportedLocationStatus,
  type AccountCatalogAvailability,
  type CredentialProfile,
  type CredentialUnusableObservation,
  type GlobalConfig,
} from "@claudexor/schema";
import { redactSecrets } from "@claudexor/util";
import type { ModelLoginReadiness } from "./model-login-readiness.js";
import {
  accountObservations,
  displayAccountObservation,
  type AccountObservation,
} from "./account-observations.js";

export interface AccountCatalogContext {
  config: GlobalConfig;
  quota: VendorQuotaObservations;
  unusable?: readonly CredentialUnusableObservation[];
  loginReadiness?: ModelLoginReadiness;
}

function catalogProblem(code: string, message: string, context = {}): ControlProblem {
  return ControlProblem.parse({ code, message, retryable: false, context });
}

/** Display membership uses the durable enabled registry, never the inference pool selector. */
export function catalogProfiles(
  context: AccountCatalogContext,
  harnessId: string,
  credentialProfileId?: string,
  managedLoginOnly = false,
): CredentialProfile[] {
  const profiles = context.config.credential_profiles.filter(
    (profile) => !managedLoginOnly || profile.credential_kind === "config_dir_login",
  );
  if (credentialProfileId) {
    try {
      return [resolveCredentialProfile(profiles, credentialProfileId, harnessId)];
    } catch {
      throw Object.assign(
        new Error("The pinned catalog account is unknown, disabled, or incompatible"),
        {
          code: "model_account_unavailable",
          status: 409,
          retryable: false,
        },
      );
    }
  }
  return profiles.filter((profile) => profile.enabled && profile.harness_id === harnessId);
}

async function accountAvailability(
  context: AccountCatalogContext,
  adapter: HarnessAdapter | undefined,
  profile: CredentialProfile,
  signal?: AbortSignal,
): Promise<AccountCatalogAvailability & { canReadCatalog: boolean }> {
  const row = { credentialProfileId: profile.profile_id };
  const unavailable = (problem: ControlProblem) => ({
    ...row,
    availability: "unavailable" as const,
    problem,
    canReadCatalog: false,
  });
  if (context.config.harnesses[profile.harness_id]?.enabled === false)
    return unavailable(
      catalogProblem("model_source_unavailable", "This harness is disabled in settings"),
    );
  const cardinality = credentialProfilePolicyState({
    adapter,
    registry: context.config.credential_profiles,
  });
  if (cardinality.ambiguous && profile.credential_kind !== "api_key")
    return unavailable(
      catalogProblem(
        "credential_profile_ambiguous",
        "The enabled profile set exceeds this platform's credential policy",
      ),
    );
  const evidence = {
    quota: context.quota,
    unusable: context.unusable ?? [],
    model: null,
    route:
      profile.credential_kind === "api_key"
        ? ("managed_api_key" as const)
        : ("vendor_native" as const),
  };
  const status = composeCredentialProfileEvidence(
    (await displayAccountObservation(profile, adapter, false, signal, context.loginReadiness))
      .status,
    evidence,
  );
  if (!profileStatusAdmits(profile, status)) {
    const refusal = applicableCredentialUnusable(status, evidence);
    // #793: signed in but refused where it is; sign-in guidance would not help.
    const location = isUnsupportedLocationStatus(status);
    const revoked = refusal
      ? refusal.code === "auth_revoked"
      : !location && status.verification_source === "vendor" && status.verification === "failed";
    const unknown = !revoked && (status.availability === "unknown" || status.stale === true);
    return {
      ...row,
      availability: unknown ? "unknown" : "unavailable",
      problem: catalogProblem(
        unknown
          ? "catalog_account_status_unknown"
          : revoked
            ? "auth_required"
            : location
              ? "account_location_unsupported"
              : refusal
                ? "credential_unusable"
                : "auth_unavailable",
        location
          ? "The vendor does not offer its service to this signed-in account in its current location"
          : "The account has no verified current catalog credential",
        { observedAt: status.last_verified_at },
      ),
      canReadCatalog: false,
    };
  }
  // Inventory is available to explicit pins, including manual accounts. A
  // shared vendor block must still be visible on each affected inventory.
  const rules = new AccountRules({
    registry: context.config.credential_profiles,
    harnessId: profile.harness_id,
    facts: context.quota.accountFacts,
  });
  const blocked = profileQuotaBlock(
    rules.readings(context.quota.snapshots, profile.profile_id),
    profile.harness_id,
    profile.profile_id,
    profile.credential_kind === "api_key" ? "api_key" : "local_session",
  );
  return {
    ...row,
    availability: blocked ? "unavailable" : "available",
    problem: blocked
      ? blocked.reopening === "unknown"
        ? catalogProblem(
            REOPENING_UNKNOWN_REFUSAL_CODE,
            "The vendor refused further usage on this account, with no reopening time named",
            { resetsAt: null },
          )
        : catalogProblem("subscription_window_exhausted", "The account has an active quota limit", {
            resetsAt: blocked.resets_at,
          })
      : null,
    // Quota blocks inference, not a read of the account's inventory.
    canReadCatalog: true,
  };
}

/** Each account retains its own cold display acquisition, including failure. */
export async function enumerateAccountCatalogs<T>(input: {
  context: AccountCatalogContext;
  adapter: HarnessAdapter | undefined;
  profiles: readonly CredentialProfile[];
  read(
    profile: CredentialProfile,
    canReadCatalog: boolean,
    signal: AbortSignal,
    diagnosticGeneration?: DiagnosticGeneration,
  ): Promise<T | null>;
  signal?: AbortSignal;
  observationKey: string;
  /** A diagnostic-free read cannot populate or join the ordinary acquisition. */
  withoutGeneration?(profile: CredentialProfile): boolean;
  project?(
    observation: AccountObservation<T | null>,
    profile: CredentialProfile,
  ): Promise<T | null>;
}): Promise<Array<AccountCatalogAvailability & { catalog: T | null }>> {
  const rows = await Promise.all(
    input.profiles.map(async (profile) => {
      const { canReadCatalog, ...facts } = await accountAvailability(
        input.context,
        input.adapter,
        profile,
        input.signal,
      );
      try {
        const withoutGeneration = input.withoutGeneration?.(profile) === true;
        const observed = await accountObservations.read(
          withoutGeneration ? `${input.observationKey}:no-generation` : input.observationKey,
          profile,
          (signal) =>
            withoutGeneration
              ? input.read(profile, canReadCatalog, signal, "forbidden")
              : input.read(profile, canReadCatalog, signal),
          false,
          input.adapter?.program,
          input.signal,
          withoutGeneration ? { transient: true } : undefined,
        );
        const { value: catalog } = observed;
        const row =
          catalog === null && facts.problem === null
            ? {
                ...facts,
                availability: "unknown" as const,
                problem: catalogProblem(
                  "model_catalog_unavailable",
                  "This account has no catalog observation",
                ),
                catalog,
              }
            : { ...facts, catalog };
        const project = input.project;
        return {
          row,
          project: canReadCatalog && project ? () => project(observed, profile) : null,
        };
      } catch (error) {
        input.signal?.throwIfAborted();
        const provided = ControlProblem.safeParse(
          error && typeof error === "object" && "problem" in error ? error.problem : null,
        );
        const problem = provided.success
          ? provided.data
          : catalogProblem("model_catalog_unavailable", "This account's catalog could not be read");
        // An upstream outage does not prove authentication is absent or revoked.
        const refused =
          problem.code === "auth_required" || problem.code === "subscription_window_exhausted";
        return {
          row: {
            ...facts,
            availability: refused
              ? ("unavailable" as const)
              : facts.availability === "unavailable"
                ? ("unavailable" as const)
                : ("unknown" as const),
            problem: ControlProblem.parse(JSON.parse(redactSecrets(JSON.stringify(problem)))),
            catalog: null,
          },
          project: null,
        };
      }
    }),
  );
  return Promise.all(
    rows.map(async ({ row, project }) => (project ? { ...row, catalog: await project() } : row)),
  );
}
