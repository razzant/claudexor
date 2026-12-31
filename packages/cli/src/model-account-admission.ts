import {
  credentialProfilePolicyState,
  observeHarnessProgram,
  type AdapterRegistry,
  type ModelAdapter,
  type ProgramObservation,
} from "@claudexor/core";
import type { CredentialUnusableLedger } from "@claudexor/daemon";
import {
  AccountRules,
  probeCredentialProfileStatus,
  profileStatusAdmits,
  resolveAccountForRun,
  type AccountPoolCause,
  resolveCredentialProfile,
  composeCredentialProfileEvidence,
  applicableCredentialUnusable,
  pinnedVerificationSuffix,
  vendorCredentialObservation,
  type VendorQuotaObservations,
} from "@claudexor/orchestrator";
import {
  GlobalConfig,
  claudeCreditFamily,
  type ControlProblem,
  type CreditAdmission,
  type CredentialProfile,
  type CredentialProfileStatus,
  type CredentialUnusableObservation,
  type ModelAccountChoice,
  type ModelRoutingEvidence,
  type QuotaRequestKind,
  type QuotaSnapshot,
} from "@claudexor/schema";
import { errorCode } from "@claudexor/util";
import { boundPreferredProfileId, resolveWithBoundFallback } from "./model-clean-sibling.js";
import type { ModelLoginReadiness } from "./model-login-readiness.js";
import type { Dependencies, ModelSource } from "./model-service-dependencies.js";
import {
  modelError,
  modelRefusal,
  poolExhausted,
  refusalProblem,
} from "./model-service-refusals.js";

type AccountResolutionContext = Parameters<typeof resolveAccountForRun>[0];

/** Pin/pool readiness only. Mutable decision facts are re-read after awaits;
 * this consumes raw observations, never account display projections. */
async function admitModelAccount(args: {
  source: { credentialHarness: string; adapter: Pick<ModelAdapter, "id"> };
  account: ModelAccountChoice;
  model: string | null;
  signal: AbortSignal;
  config: () => GlobalConfig;
  registry: AdapterRegistry;
  readiness: ModelLoginReadiness;
  quotaEvidence: () => VendorQuotaObservations;
  unusable: CredentialUnusableLedger;
}) {
  const { source, account, model, signal, config, registry, readiness, quotaEvidence, unusable } =
    args;
  signal.throwIfAborted();
  const cfg = config();
  const harnessId = source.credentialHarness;
  const harness = cfg.harnesses[harnessId];
  const policy =
    harness?.profile_policy ??
    GlobalConfig.parse({ harnesses: { [harnessId]: {} } }).harnesses[harnessId]!.profile_policy;
  if (harness?.enabled === false) throw sourceDisabled();
  const profiles = managedRows(cfg).map((profile) => ({ ...profile }));
  const pinnedProfile =
    account.mode === "pin" ? pinnedRow(cfg, harnessId, account.profileId) : null;
  readiness.prune(cfg.credential_profiles);
  const adapter = registry.get(harnessId);
  // One program observation serves every profile of this selection.
  let program: Promise<ProgramObservation> | undefined;
  const probeWith =
    (check: LoginProbe): LoginProbe =>
    async (profile) => {
      signal.throwIfAborted();
      // A vendor revocation is stronger than local login readiness. No child is
      // needed to rediscover it, and the resolver still composes live evidence.
      if (credentialRefusal(source.adapter.id, profile, quotaEvidence(), unusable.live(), model))
        return probeCredentialProfileStatus(profile, undefined);
      return check(profile);
    };
  const check: LoginProbe = (profile) => {
    // A profile without reusable file identity needs no version child.
    if (adapter!.credentialProfileIdentity) program ??= observeHarnessProgram(adapter!.program);
    return readiness.probe(profile, adapter!, signal, { observed: program });
  };
  const probe = adapter?.probeCredentialProfile && probeWith(check);
  // Without a file identity every login check is a child process, and each
  // catalog miss makes this selection pick again.
  const repeats =
    probe && !adapter?.credentialProfileIdentity
      ? rememberRefusals(
          check,
          account.mode === "auto" ? account.preferredProfileId : undefined,
          ({ harness_id, profile_id }) => unusable.credentials.generation(harness_id, profile_id),
          signal,
        )
      : undefined;
  if (pinnedProfile) {
    // Preserve a confirmed sign-in remedy across subsequent pinned calls, and
    // one recorded while the probe ran: it is judged on the snapshots composed.
    // Local probe failures and generic unavailability do not prove revocation.
    const refuse = (
      quota: VendorQuotaObservations,
      live: readonly CredentialUnusableObservation[],
    ) => {
      const refusal = credentialRefusal(source.adapter.id, pinnedProfile, quota, live, model, true);
      if (refusal) throw refusal;
    };
    refuse(quotaEvidence(), unusable.live());
    const raw = await probeCredentialProfileStatus(pinnedProfile, probe);
    signal.throwIfAborted();
    const quota = quotaEvidence();
    const live = unusable.live();
    refuse(quota, live);
    const status = composeCredentialProfileEvidence(raw, {
      quota,
      unusable: live,
      model,
      route: "vendor_native",
    });
    if (!profileStatusAdmits(pinnedProfile, status)) throw modelError("auth_unavailable", NO_LOGIN);
  }
  return {
    sourceId: source.adapter.id,
    // One ready pool across all catalog picks, including the pass that permits credits.
    creditPool: new Set<CredentialProfile>(),
    harnessId,
    policy,
    profiles,
    bound: account.mode === "auto" ? account.preferredProfileId : null,
    /** Asks the login itself each time: a pin, and what follows this selection. */
    probe,
    /** For this selection's own picks, when each check is a child process. */
    ...(repeats ? { pickProbe: probeWith(repeats.check), knownUnready: repeats.known } : {}),
    pinnedProfile,
    signal,
  };
}

type LoginProbe = (profile: CredentialProfile) => Promise<CredentialProfileStatus>;

/** Within one selection, a login whose status admits nothing there is asked once
 * per credential generation; later picks read that exact status, an unanswered
 * check's uncertainty included. A status that can admit is never kept, so every
 * account is chosen on a check made for that pick. */
function rememberRefusals(
  ask: LoginProbe,
  preferredProfileId: string | undefined,
  generationOf: (profile: CredentialProfile) => number,
  signal: AbortSignal,
) {
  const refused = new Map<string, { generation: number; status: CredentialProfileStatus }>();
  const known = (profile: CredentialProfile) => {
    const seen = refused.get(profile.profile_id);
    return seen && Object.is(seen.generation, generationOf(profile)) ? seen.status : undefined;
  };
  const check: LoginProbe = async (profile) => {
    const seen = known(profile);
    if (seen) return seen;
    const generation = generationOf(profile);
    const status = await probeCredentialProfileStatus(profile, ask);
    signal.throwIfAborted();
    // As the resolver reads it: only the preferred row may lean on a stale answer.
    const allowStale = profile.profile_id === preferredProfileId;
    if (!profileStatusAdmits(profile, status, { allowStale, unpinned: true }))
      refused.set(profile.profile_id, { generation, status });
    return status;
  };
  return { check, known: (profile: CredentialProfile) => known(profile) !== undefined };
}

const NO_LOGIN = "The pinned model account has no verified current authentication";
const sourceDisabled = () =>
  modelError("model_source_unavailable", "This model source is disabled in settings");
// The first model transport admits only the existing managed-login rows.
// API-key and OAuth secret-reference rows remain Agent capabilities.
const managedRows = (cfg: GlobalConfig) =>
  cfg.credential_profiles.filter((row) => row.credential_kind === "config_dir_login");

function pinnedRow(cfg: GlobalConfig, harnessId: string, profileId: string): CredentialProfile {
  try {
    return resolveCredentialProfile(managedRows(cfg), profileId, harnessId);
  } catch {
    throw modelError(
      "model_account_unavailable",
      "The pinned managed model account is unknown, disabled, or incompatible",
    );
  }
}

/** A live credential verdict outranks local login readiness: a revocation is a
 * sign-in remedy with its date; any other unusable verdict leaves no verified login
 * (a strict pin also names a stored verification hold, as run admission does).
 * The probe shortcut, pin admission and the post-wait re-check share this refusal. */
function credentialRefusal(
  sourceId: string,
  profile: CredentialProfile,
  quota: VendorQuotaObservations,
  unusable: readonly CredentialUnusableObservation[],
  model: string | null,
  pinned = false,
): Error | null {
  const dead = applicableCredentialUnusable(profile, {
    quota,
    unusable,
    model,
    route: "vendor_native",
  });
  const vendor = vendorCredentialObservation(quota, profile.harness_id, profile.profile_id);
  const observedAt =
    (dead?.code === "auth_revoked" ? dead.observed_at : null) ??
    (vendor?.outcome === "revoked" ? vendor.observed_at : null);
  if (!observedAt)
    return dead
      ? modelError("auth_unavailable", NO_LOGIN + (pinned ? pinnedVerificationSuffix(dead) : ""))
      : null;
  const message = "The pinned managed model account requires sign-in";
  return modelRefusal({
    code: "auth_required",
    message,
    retryable: false,
    context: { source: sourceId, credentialProfileId: profile.profile_id, observedAt },
  });
}

/** After a wait only the account waited for is judged again, from its own live
 * facts and with the refusals a strict pin of it gets: a disabled source (thrown,
 * as admission refuses every account), an unknown or disabled row, a revoked or
 * unusable credential, then live usage against the admission-time headroom policy
 * and the owner's live rules for single accounts. An account the engine picked by
 * itself is also refused once a rule takes it out of automatic choices. Marks only
 * reorder; selection reads them live. No probe or vendor read. */
export type ModelAccountJudgement = {
  refusal: Error | null;
  creditAdmission?: CreditAdmission;
  reserve?: boolean;
};

async function liveAccountRefusal(args: {
  sourceId: string;
  harnessId: string;
  profile: CredentialProfile | string;
  profiles: readonly CredentialProfile[];
  bound?: string | null;
  model: string | null;
  requestKind: QuotaRequestKind;
  config: GlobalConfig;
  policy: GlobalConfig["harnesses"][string]["profile_policy"];
  quota: VendorQuotaObservations & { snapshots: readonly QuotaSnapshot[] };
  unusable: readonly CredentialUnusableObservation[];
  /** The request's credit view of this account; absent keeps the ordinary refusal. */
  creditAdmission?: AccountResolutionContext["creditAdmission"];
  creditPool: ReadonlySet<CredentialProfile>;
  observations?: AccountResolutionContext["observations"];
  fingerprints?: AccountResolutionContext["fingerprints"];
  pinnedProfile?: CredentialProfile | null;
}): Promise<ModelAccountJudgement> {
  const { harnessId, profile, model, quota, unusable, pinnedProfile } = args;
  const profileId = typeof profile === "string" ? profile : profile.profile_id;
  if (args.config.harnesses[harnessId]?.enabled === false) throw sourceDisabled();
  let row: CredentialProfile;
  try {
    row = pinnedRow(args.config, harnessId, profileId);
  } catch (error) {
    return { refusal: error as Error };
  }
  const refusal = credentialRefusal(args.sourceId, row, quota, unusable, model, !!pinnedProfile);
  if (refusal) return { refusal };
  const registry = args.config.credential_profiles;
  const policy = {
    ...(args.config.harnesses[harnessId]?.profile_policy ?? args.policy),
    headroom_threshold: args.policy.headroom_threshold,
  };
  const rules = new AccountRules({
    registry,
    harnessId,
    policy,
    facts: quota.accountFacts,
    creditEvidence: () => ({ quota, unusable }),
  });
  const selected =
    typeof profile === "string"
      ? args.profiles.find((p) => p.harness_id === harnessId && p.profile_id === profileId)
      : profile;
  const held = selected
    ? rules.assignmentHold(selected, { pinned: !!pinnedProfile, bound: args.bound })
    : "account not present at selection";
  if (!selected || held)
    return {
      refusal: modelError(
        "model_account_unavailable",
        `The chosen model account is now held back by account settings: ${held}`,
      ),
    };
  let creditAdmission: CreditAdmission | undefined;
  try {
    await resolveAccountForRun({
      harnessId,
      registry,
      policy,
      snapshots: quota.snapshots,
      quota,
      unusable,
      requestKind: args.requestKind,
      probe: undefined,
      // The strict recheck keeps the resolver's choice and its ready binding.
      // Only the caller's actual pin can override rules on a paid send.
      pinnedProfile: selected,
      boundProfileId: null,
      threadId: null,
      model,
      defaultRoute: null,
      nativeCredentialsDisabled: true,
      authPreference: "subscription",
      creditAdmission: args.creditAdmission,
      observations: args.observations,
      fingerprints: args.fingerprints,
      onCreditSelected: (admission) => {
        creditAdmission = admission;
      },
      notePoolApiKeyRoute: () => {},
      emit: () => {},
    });
    if (creditAdmission && !pinnedProfile) {
      const hold = rules.creditHold(row, () => quota.snapshots, model, args.creditPool, args.bound);
      if (hold) throw modelError("credential_pool_exhausted", `Cannot use credits: ${hold}`);
    }
    return { refusal: null, creditAdmission, reserve: rules.of(row.profile_id).role === "reserve" };
  } catch (error) {
    // The strict pin's own typed quota refusal, exactly as a repeat throws it.
    if (error instanceof Error && "problem" in error) return { refusal: error };
    throw error;
  }
}

/** Credential admission for raw model catalogs, text and images. The shared
 * resolver owns pool and pin policy; this layer narrows it to managed logins. */
export function createModelAccountAdmission(args: {
  deps: Pick<Dependencies, "quota" | "observations" | "unusable" | "lastService">;
  capabilities: NonNullable<Dependencies["capabilities"]>;
  config: () => GlobalConfig;
  registry: AdapterRegistry;
  readiness: ModelLoginReadiness;
}) {
  const { deps, capabilities, config, registry, readiness } = args;
  const { observations, unusable } = deps;
  const quotaEvidence = () => ({ ...deps.quota().read(), honored: unusable.honored() });
  // Selection judges each window at the decision, exactly like run admission (#457).
  const admissionEvidence = () => ({ ...quotaEvidence(), ...deps.quota().readAdmission() });
  const admitAccount = (
    source: ModelSource,
    account: ModelAccountChoice,
    model: string | null,
    signal: AbortSignal,
  ) =>
    admitModelAccount({
      source,
      account,
      model,
      signal,
      config,
      registry,
      readiness,
      quotaEvidence,
      unusable,
    });
  const recheck = (
    admitted: Awaited<ReturnType<typeof admitAccount>>,
    model: string | null,
    requestKind: QuotaRequestKind,
    profile: CredentialProfile | string,
    creditAdmission?: AccountResolutionContext["creditAdmission"],
    quota = admissionEvidence(),
  ) =>
    liveAccountRefusal({
      ...admitted,
      profile,
      model,
      requestKind,
      config: config(),
      quota,
      unusable: unusable.live(),
      creditAdmission,
      ...(creditAdmission
        ? {
            observations: observations.live(),
            fingerprints: observations.fingerprintsFor(admitted.harnessId),
          }
        : {}),
    });
  const pickAccount = async (input: {
    account: ModelAccountChoice;
    model: string | null;
    admitted: Awaited<ReturnType<typeof admitAccount>>;
    excluded: Set<string>;
    catalogRefusals: Map<string, ControlProblem>;
    requestKind: QuotaRequestKind;
    poolEvents?: ModelRoutingEvidence["poolEvents"];
    admissionCauses?: Set<AccountPoolCause>;
    creditAdmission?: AccountResolutionContext["creditAdmission"];
  }) => {
    const { account, model, admitted, excluded, catalogRefusals, requestKind, creditAdmission } =
      input;
    const { sourceId, harnessId, policy, profiles, pinnedProfile } = admitted;
    for (;;) {
      let currentQuota = admissionEvidence();
      const obsRows = observations.live();
      const fingerprints = observations.fingerprintsFor(harnessId);
      const boundId = boundPreferredProfileId({
        account,
        harnessId,
        model,
        capabilities,
        observations: obsRows,
        fingerprints,
      });
      let profile: CredentialProfile | null;
      try {
        profile = await resolveWithBoundFallback({
          account,
          boundId,
          excluded,
          signal: admitted.signal,
          isPoolExhausted: (error) => errorCode(error) === "credential_pool_exhausted",
          run: (boundProfileId) =>
            resolveAccountForRun({
              harnessId,
              registry: profiles,
              policy,
              profileCardinality: credentialProfilePolicyState({
                adapter: registry.get(harnessId),
                registry: profiles,
              }),
              snapshots: currentQuota.snapshots,
              requestKind,
              quota: currentQuota,
              unusable: unusable.live(),
              // The bound login's reserve can change during a credit-pass probe.
              readPoolEvidence: creditAdmission
                ? () => {
                    currentQuota = admissionEvidence();
                    return { quota: currentQuota, unusable: unusable.live() };
                  }
                : undefined,
              observations: obsRows,
              fingerprints,
              lastService: deps.lastService,
              probe: admitted.pickProbe ?? admitted.probe,
              // Without an owned file version no login proof is ever reused
              // (Claude), so a whole pool would be checked on every call.
              probeInRankOrder: !registry.get(harnessId)?.credentialProfileIdentity,
              knownUnready: admitted.knownUnready,
              pinnedProfile,
              boundProfileId,
              threadId: null,
              model,
              excludedProfileIds: excluded,
              creditPool: admitted.creditPool,
              defaultRoute: null,
              // No unregistered/default login or API-key route for raw models.
              nativeCredentialsDisabled: true,
              authPreference: "subscription",
              creditAdmission,
              notePoolApiKeyRoute: () => {},
              noteKnownPoolCause: (cause) => void input.admissionCauses?.add(cause),
              emit: (type, payload) => void input.poolEvents?.push({ type, payload }),
            }),
        });
      } catch (error) {
        admitted.signal.throwIfAborted();
        if (errorCode(error) !== "credential_pool_exhausted") throw error;
        // A live block outranks an earlier refusal of this selection.
        const causes = new Map(catalogRefusals);
        for (const [id, refusal] of causes) {
          const { refusal: live } = await recheck(
            admitted,
            model,
            requestKind,
            id,
            creditAdmission,
            currentQuota,
          );
          causes.set(id, live ? refusalProblem(live) : refusal);
        }
        throw poolExhausted(sourceId, error, causes);
      }
      if (!profile)
        throw modelError("model_account_unavailable", "Connect a managed account for model calls");
      // A pin is checked against live facts after reading its catalog.
      if (pinnedProfile) return { profile, onCredits: false };
      const { refusal, creditAdmission: admission } = await recheck(
        admitted,
        model,
        requestKind,
        profile,
        creditAdmission,
      );
      if (!refusal) return { profile, onCredits: !!admission };
      catalogRefusals.set(profile.profile_id, refusalProblem(refusal));
      excluded.add(profile.profile_id);
    }
  };
  /** Judge both selector and resolved model. Keep the selector on the request. */
  const judgeModel = async (
    source: ModelSource,
    admitted: Parameters<typeof recheck>[0],
    model: string | null,
    catalogRead: object | undefined,
    profile: CredentialProfile,
    credit: Parameters<typeof recheck>[4],
  ) => {
    const asked = await recheck(admitted, model, "text", profile, credit);
    const exact =
      model !== null && catalogRead ? source.adapter.resolvedModel?.(catalogRead, model) : null;
    if (asked.refusal) return asked;
    const resolved =
      exact && exact !== model ? await recheck(admitted, exact, "text", profile, credit) : asked;
    if (resolved.refusal) return resolved;
    if (source.credentialHarness !== "claude") return asked;
    const selected = resolved.creditAdmission ? resolved : asked;
    if (selected.creditAdmission?.harnessId === "claude" && !claudeCreditFamily(exact ?? model))
      return {
        refusal: modelError("model_unavailable", "No included Claude model was confirmed."),
      };
    return selected;
  };
  return { admitAccount, recheck, pickAccount, quotaEvidence, admissionEvidence, judgeModel };
}
