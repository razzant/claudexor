import { randomUUID } from "node:crypto";
import { credentialMutationWindowOpen } from "@claudexor/core";
import {
  AccountCreditStoreError,
  creditProfileBinding,
  loadConfigCached,
  readAccountCreditGrants,
  updateAccountCreditGrants,
} from "@claudexor/config";
import {
  codexCreditCoverageProblem,
  codexCreditPayerId,
  type AccountObservationLedger,
  type CreditRetirement,
  type QuotaRegistry,
} from "@claudexor/daemon";
import { claudeCreditIdentity } from "@claudexor/harness-claude";
import { claudeCreditView } from "./claude-credit-coverage.js";
import { codexAccountFingerprint } from "@claudexor/harness-codex";
import {
  AccountRules,
  applicableCredentialUnusable,
  liveSoftObservationMarks,
  profileHeadroomBreach,
} from "@claudexor/orchestrator";
import { hashJson, noProjectRepoRoot } from "@claudexor/util";
import {
  AccountCreditClient,
  NATIVE_CREDIT_HARNESSES,
  type AccountCreditGrant,
  type AccountPolicyFact,
  type ControlAccountCredit,
  type ControlAccountCreditsResponse,
  type ControlAccountCreditsUpdateRequest,
  type CreditAdmission,
  type CreditApproval,
  type CredentialProfile,
  type GlobalConfig,
} from "@claudexor/schema";

const globalConfig = () => loadConfigCached(noProjectRepoRoot()).global;
export const nativeCreditHarnesses = NATIVE_CREDIT_HARNESSES;

function eligibleReadGrants(): AccountCreditGrant[] | undefined {
  try {
    return readAccountCreditGrants();
  } catch (error) {
    if (!(error instanceof AccountCreditStoreError)) throw error;
    // Storage failure affects only optional paid admission. The dedicated
    // account-credit controls report it, without pretending consent is off.
    return undefined;
  }
}

function currentPayerId(profile: CredentialProfile): string | null {
  if (credentialMutationWindowOpen(profile.harness_id, profile.profile_id)) return null;
  if (profile.harness_id === "claude")
    return claudeCreditIdentity(profile.isolation_locator)?.payerId ?? null;
  const fingerprint = codexAccountFingerprint(profile.isolation_locator);
  return fingerprint === null ? null : codexCreditPayerId(fingerprint);
}

function codexCreditRules(config: GlobalConfig, facts: readonly AccountPolicyFact[]) {
  return new AccountRules({
    registry: config.credential_profiles,
    harnessId: "codex",
    policy: config.harnesses.codex?.profile_policy,
    facts,
  });
}

function codexPolicyProblem(config?: GlobalConfig, rule?: ReturnType<AccountRules["of"]>) {
  if (config?.routing.paid_fallback === "never") return "paid_fallback_disabled";
  const threshold = config?.harnesses.codex?.profile_policy?.headroom_threshold ?? 1;
  return threshold < 1 || rule?.weeklyKeepPercent ? "owner_reserve" : null;
}

function codexCoverage(
  registry: QuotaRegistry,
  profile: CredentialProfile,
  payerId: string,
  model: string | null,
  sharedWith: readonly string[],
) {
  const { payer, resources, snapshots, shared, sharedVeto, now } = registry.codexCredits.facts(
    profile.profile_id,
    sharedWith,
  );
  if (!payer || payer.payerId !== payerId) return "paired_poll_unavailable";
  if (sharedVeto) return sharedVeto;
  // Coverage finds the paired poll by timestamp. Require that exact poll on the
  // selected login and put it first even when two logins polled in the same tick.
  if (!snapshots.some((s) => s.source === "codex_app_server" && s.observed_at === payer.observedAt))
    return "paired_poll_unavailable";
  const problem = codexCreditCoverageProblem(
    [...snapshots, ...shared],
    resources,
    payer,
    model,
    now,
  );
  if (problem) return problem;
  for (const peer of shared) {
    // A scoped window can be spent without a dated reset. Credits only
    // cover ordinary text windows, never another model's independent cap.
    const scoped = peer.constraints.filter(
      (c) => c.applies_to_models?.length || c.applies_to_model_prefixes?.length,
    );
    if (
      profileHeadroomBreach(
        [{ ...peer, constraints: scoped }],
        "codex",
        peer.subject.subject_id,
        1,
        model,
        "text",
        now,
      )
    )
      return "quota_blocked";
  }
  const unusable = registry.codexCredits.options.unusable;
  const refusal =
    unusable &&
    applicableCredentialUnusable(profile, {
      route: "vendor_native",
      model,
      unusable: unusable.live(),
      quota: { snapshots, absences: [], honored: unusable.honored() },
    });
  return refusal?.code ?? null;
}

/** Re-read current GLOBAL consent at admission. A captured routing config can
 * narrow but never grant spending, and a replaced/disabled profile cannot qualify. */
export function creditForProfile(
  registry: QuotaRegistry,
  approval: CreditApproval | undefined,
  profile: CredentialProfile,
  model: string | null,
  config?: GlobalConfig,
  pinnedProfileId?: string | null,
  requestedModel = model,
  observations?: AccountObservationLedger,
): CreditAdmission | undefined {
  if (
    !approval ||
    !nativeCreditHarnesses.includes(profile.harness_id) ||
    profile.credential_kind !== "config_dir_login" ||
    !profile.enabled
  )
    return undefined;
  const current = globalConfig();
  const pinned = pinnedProfileId === profile.profile_id;
  const registered = current.credential_profiles.find(
    (p) =>
      p.harness_id === profile.harness_id &&
      p.profile_id === profile.profile_id &&
      p.enabled &&
      p.credential_kind === profile.credential_kind &&
      p.created_at === profile.created_at &&
      p.isolation_locator === profile.isolation_locator,
  );
  if (!registered) return undefined;
  const binding = creditProfileBinding(registered);
  const grant = eligibleReadGrants()?.find(
    (grant) =>
      grant.enabled &&
      grant.client === approval.client &&
      grant.harness_id === profile.harness_id &&
      grant.profile_id === profile.profile_id &&
      grant.profile_binding === binding &&
      approval.revisions.includes(grant.revision),
  );
  if (!grant) return undefined;
  const view =
    profile.harness_id === "claude"
      ? claudeCreditView(
          registry,
          model,
          current,
          config,
          requestedModel,
          pinned ? undefined : AccountRules.creditBinding(profile),
        )
      : null;
  const payerId = view ? view.payer(registered) : currentPayerId(registered);
  if (!payerId || grant.payer_id !== payerId) return undefined;
  if (view) {
    if (view.problem(registered, pinned)) return undefined;
  } else {
    const facts = registry.readAccountPolicyFacts();
    if (
      config &&
      codexPolicyProblem(config, codexCreditRules(config, facts).of(profile.profile_id))
    )
      return undefined;
    const rule = codexCreditRules(current, facts).of(profile.profile_id);
    if (
      codexPolicyProblem(current, rule) ||
      (!pinned && rule.excluded) ||
      codexCoverage(registry, registered, payerId, model, rule.sharedWith)
    )
      return undefined;
  }
  if (observations) {
    const evidence = {
      harnessId: profile.harness_id,
      now: Date.now(),
      observations: observations.live().filter((row) => row.kind === "substituted"),
      fingerprints: observations.fingerprintsFor(profile.harness_id),
    };
    const substituted = (model: string | null) =>
      liveSoftObservationMarks({ ...evidence, model }).isMarked(profile.profile_id);
    // Substitutions are recorded under the requested selector, even when
    // only its resolution has a spent window.
    const selector = profile.harness_id === "claude" ? (requestedModel ?? "default") : model;
    if (substituted(model) || (selector !== model && substituted(selector))) return undefined;
  }
  return {
    client: approval.client,
    harnessId: profile.harness_id,
    profileId: profile.profile_id,
    payerId,
  };
}

/** Harnesses whose lanes choose their account again before every later launch. Codex reads its
 * login from a file. Claude has to start a child process for it, and a check that gives no
 * answer ends the run, so its lanes do that only when this request may spend on Claude. */
export function creditReadmissionHarnesses(approval?: CreditApproval): readonly string[] {
  const claude = approval
    ? eligibleReadGrants()?.some(
        (grant) =>
          grant.harness_id === "claude" &&
          grant.enabled &&
          grant.client === approval.client &&
          approval.revisions.includes(grant.revision),
      )
    : false;
  return claude ? nativeCreditHarnesses : nativeCreditHarnesses.filter((id) => id !== "claude");
}

/** Synthesizes admission input only for the read-only catalog. It is not
 * attached to a subsequent run or dispatch; the caller must supply approval. */
export function creditApprovalForClient(
  _registry: QuotaRegistry,
  client: string,
  config?: GlobalConfig,
): CreditApproval | undefined {
  if (!AccountCreditClient.safeParse(client).success || config?.routing.paid_fallback === "never")
    return undefined;
  const current = globalConfig();
  if (current.routing.paid_fallback === "never") return undefined;
  const revisions = eligibleReadGrants()
    ?.filter(
      (grant) =>
        grant.client === client &&
        grant.enabled &&
        nativeCreditHarnesses.includes(grant.harness_id) &&
        (grant.harness_id !== "codex" ||
          (!codexPolicyProblem(current) && !codexPolicyProblem(config))) &&
        current.credential_profiles.some(
          (p) =>
            p.harness_id === grant.harness_id &&
            p.profile_id === grant.profile_id &&
            p.credential_kind === "config_dir_login" &&
            p.enabled &&
            creditProfileBinding(p) === grant.profile_binding,
        ),
    )
    .map((grant) => grant.revision);
  return revisions?.length ? { client, revisions } : undefined;
}

function offRevision(
  client: string,
  profile: CredentialProfile,
  binding: { payerId: string; revisionScope: string },
  storedRevision?: string,
): string {
  // Stamp even a saved OFF row with this verified binding's incarnation, so
  // a delayed PATCH cannot enable it after A → B → A or after daemon restart.
  return hashJson([
    "claudexor/account-credits/off/v1",
    client,
    profile.harness_id,
    profile.profile_id,
    profile.created_at,
    profile.isolation_locator,
    binding.payerId,
    binding.revisionScope,
    storedRevision ?? null,
  ]);
}

function livePayer(registry: QuotaRegistry, profile: CredentialProfile, payer = currentPayerId) {
  if (profile.harness_id === "claude") {
    const proof = registry.claudeCredits.read(profile.profile_id);
    return proof &&
      proof.registration === creditProfileBinding(profile) &&
      payer(profile) === proof.payerId
      ? {
          payerId: proof.payerId,
          revisionScope: proof.revisionScope,
          supportsGrants: !!proof.creditPlan,
        }
      : null;
  }
  const binding = registry.codexCredits.read(profile.profile_id);
  return binding && currentPayerId(profile) === binding.payerId
    ? { payerId: binding.payerId, revisionScope: binding.revisionScope, supportsGrants: true }
    : null;
}

function accountCredits(
  registry: QuotaRegistry,
  query: { client: string; model?: string },
  config: GlobalConfig,
): ControlAccountCreditsResponse {
  const { client, model } = query;
  const rows: ControlAccountCredit[] = [];
  let claude: ReturnType<typeof claudeCreditView> | undefined;
  const rules = codexCreditRules(config, registry.readAccountPolicyFacts());
  const stored = config.credential_profiles.some(
    (p) => nativeCreditHarnesses.includes(p.harness_id) && p.credential_kind === "config_dir_login",
  )
    ? readAccountCreditGrants()
    : [];
  for (const profile of config.credential_profiles) {
    const { harness_id: harnessId, profile_id: profileId } = profile;
    if (
      profile.credential_kind !== "config_dir_login" ||
      !nativeCreditHarnesses.includes(harnessId)
    )
      continue;
    const base = { harnessId, profileId, mode: "native_credits" as const };
    const unavailable = {
      enabled: false,
      eligible: false,
      payerId: null,
      payerLabel: null,
      revision: null,
    };
    if (harnessId === "claude") claude ??= claudeCreditView(registry, model ?? null, config);
    const binding = livePayer(registry, profile, claude?.payer);
    const payerId = binding?.payerId;
    const registration = creditProfileBinding(profile);
    const grants = stored.filter(
      (grant) =>
        grant.client === client &&
        grant.harness_id === harnessId &&
        grant.profile_id === profileId &&
        grant.profile_binding === registration,
    );
    const prior = grants.find((grant) => grant.enabled);
    if (prior && prior.payer_id !== payerId) {
      rows.push({
        ...base,
        payerId: prior.payer_id,
        payerLabel: `Previous payer (…${prior.payer_id.slice(-6)})`,
        enabled: true,
        revision: prior.revision,
        eligible: false,
        reason: payerId ? "payer_changed" : "payer_unconfirmed",
      });
      continue;
    }
    if (binding && payerId) {
      const grant = grants.find((entry) => entry.payer_id === payerId);
      const enabled = grant?.enabled ?? false;
      if (!enabled && !binding.supportsGrants) {
        rows.push({ ...base, ...unavailable, reason: "subscription_unconfirmed" });
        continue;
      }
      const rule = rules.of(profileId);
      const policy = !profile.enabled
        ? "profile_disabled"
        : harnessId === "codex"
          ? codexPolicyProblem(config, rule)
          : config.routing.paid_fallback === "never"
            ? "paid_fallback_disabled"
            : null;
      const reason =
        policy ??
        (!enabled
          ? "consent_disabled"
          : harnessId === "claude"
            ? claude!.problem(profile)
            : codexCoverage(registry, profile, payerId, model ?? null, rule.sharedWith));
      rows.push({
        ...base,
        payerId,
        payerLabel: `${harnessId === "claude" ? "Claude" : "Codex"} payer (…${payerId.slice(-6)})`,
        enabled,
        revision: grant?.enabled
          ? grant.revision
          : offRevision(client, profile, binding, grant?.revision),
        eligible: reason === null,
        reason,
      });
      continue;
    }
    rows.push({ ...base, ...unavailable, reason: "payer_unconfirmed" });
  }
  return { client, accounts: rows };
}

const creditError = (status: number, code: string, message: string) =>
  Object.assign(new Error(message), { status, code });

function creditProfile(profileId: string, config: GlobalConfig, harnessId: string) {
  return config.credential_profiles.find(
    (row) =>
      row.harness_id === harnessId &&
      row.profile_id === profileId &&
      row.credential_kind === "config_dir_login",
  );
}

export function currentCodexCreditPayer(profileId: string, config = globalConfig()): string | null {
  const profile = creditProfile(profileId, config, "codex");
  return profile ? currentPayerId(profile) : null;
}

export function currentClaudeCreditPayer(profileId: string) {
  const profile = creditProfile(profileId, globalConfig(), "claude");
  return profile ? currentPayerId(profile) : null;
}

/** A verified login or accepted poll retires the old grant for every client,
 * under the same lock as PATCH. Prepare the private witness before taking that
 * lock, so no journal mutation runs inside it. A fresh poll for A cannot erase
 * unfinished retirement due to an already verified B. */
export function retireChangedCodexCreditGrants(
  profileId: string,
  payerId: string,
  retirement?: CreditRetirement,
): boolean {
  return retireChangedGrants("codex", profileId, payerId, retirement);
}

function retireChangedGrants(
  harnessId: string,
  profileId: string,
  payerId: string,
  retirement?: CreditRetirement,
) {
  const registered = creditProfile(profileId, globalConfig(), harnessId);
  if (!registered || currentPayerId(registered) !== payerId) return false;
  const registration = creditProfileBinding(registered);
  const prior = retirement?.pending;
  const keptPayer =
    prior?.registration === registration && prior.payerId !== payerId ? null : payerId;
  const prepare = () => retirement?.prepare({ registration, payerId: keptPayer });
  const oldGrant = (grant: AccountCreditGrant) =>
    grant.harness_id === harnessId &&
    grant.profile_id === profileId &&
    grant.profile_binding === registration &&
    grant.enabled &&
    grant.payer_id !== keptPayer;
  try {
    if (!readAccountCreditGrants().some(oldGrant)) return true;
  } catch (error) {
    // Read failure cannot show that this observation agreed with the stored grants.
    prepare();
    throw error;
  }
  prepare();
  let confirmed = false;
  updateAccountCreditGrants((grants, locked) => {
    const current = creditProfile(profileId, locked, harnessId);
    if (
      !current ||
      creditProfileBinding(current) !== registration ||
      currentPayerId(current) !== payerId
    )
      return grants;
    confirmed = true;
    return grants.some(oldGrant)
      ? grants.map((g) => (oldGrant(g) ? { ...g, enabled: false, revision: randomUUID() } : g))
      : grants;
  });
  return confirmed;
}

export const codexCreditBindings = {
  currentPayer: currentCodexCreditPayer,
  onBinding: retireChangedCodexCreditGrants,
  onClaudeBinding: retireChangedGrants.bind(null, "claude"),
};

export function accountCreditsControlServices(quotaRegistry: () => QuotaRegistry) {
  return {
    accountCredits: async (query: { client: string; model?: string }) =>
      accountCredits(quotaRegistry(), query, globalConfig()),
    updateAccountCredits: async (request: ControlAccountCreditsUpdateRequest) => {
      const registry = quotaRegistry();
      const { client, harnessId, profileId, payerId, enabled, revision } = request;
      updateAccountCreditGrants((grants, config) => {
        const profile = config.credential_profiles.find(
          (row) =>
            row.harness_id === harnessId &&
            row.profile_id === profileId &&
            row.credential_kind === "config_dir_login",
        );
        if (!profile || !nativeCreditHarnesses.includes(harnessId))
          throw creditError(404, "credential_profile_not_found", "No such account-credit profile");
        const registration = creditProfileBinding(profile);
        const sameSlot = (grant: AccountCreditGrant) =>
          grant.client === client &&
          grant.harness_id === harnessId &&
          grant.profile_id === profileId;
        const sameProfile = (grant: AccountCreditGrant) =>
          sameSlot(grant) && grant.profile_binding === registration;
        const matches = (grant: AccountCreditGrant) =>
          sameProfile(grant) && grant.payer_id === payerId;
        const prior = grants.find(matches);
        const binding = livePayer(registry, profile);
        const current = binding?.payerId === payerId ? binding : null;
        const expectedRevision = prior?.enabled
          ? prior.revision
          : current
            ? offRevision(client, profile, current, prior?.revision)
            : null;
        const canRevoke = !enabled && prior?.enabled === true;
        if (revision !== expectedRevision || (!canRevoke && !current))
          throw creditError(
            409,
            "credits_binding_changed",
            "The payer or consent changed; read the account-credit catalog again",
          );
        if (
          enabled &&
          grants.some((grant) => sameProfile(grant) && grant.enabled && grant.payer_id !== payerId)
        )
          throw creditError(
            409,
            "credits_prior_payer_enabled",
            "Revoke the previous payer's consent before enabling this payer",
          );
        if (
          (!canRevoke && !current?.supportsGrants) ||
          (enabled && (config.routing.paid_fallback === "never" || !profile.enabled))
        )
          throw creditError(
            403,
            "credits_not_allowed",
            "The subscription, account or routing policy does not allow this credit permission",
          );
        if (prior?.enabled === enabled) return grants;
        return [
          ...grants.filter((g) => !sameSlot(g) || (sameProfile(g) && g.payer_id !== payerId)),
          {
            client,
            harness_id: harnessId,
            profile_id: profileId,
            profile_binding: registration,
            payer_id: payerId,
            revision: randomUUID(),
            enabled,
          },
        ];
      });
      return accountCredits(registry, { client }, globalConfig());
    },
  };
}
