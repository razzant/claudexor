import { creditForProfile, creditReadmissionHarnesses } from "./credit-admission.js";
/**
 * ONE construction owner for the daemon's per-run Orchestrator, hoisted from
 * `claudexord` so the credential-evidence wiring (A7) lives beside the quota
 * wiring it siblings: the same event stream that feeds the quota registry
 * feeds the unusable-credential ledger's success-clearing, and the same deps
 * boundary that injects quota snapshots injects the ledger's observations.
 *
 * The account evidence is the engine store's graph (`createSqlDaemonServices`
 * builds one per store lifetime): its in-memory ledgers are bounded and
 * self-expiring, the last-served facts are durable, and the same credential
 * generation clears both. Agent Runs produce refusal marks and service facts;
 * every unpinned pool choice (runs, reviewers, the Accounts `next_up`
 * projection) reads them.
 */
import { loadConfig } from "@claudexor/config";
import { claudeCreditOrigin } from "@claudexor/harness-claude";
import { codexAccountFingerprint } from "@claudexor/harness-codex";
import type { CredentialExecutionSubject } from "@claudexor/core";
import {
  logPath,
  codexCreditPayerId,
  type AccountEvidence,
  type AccountObservationBinding,
  type QuotaRegistry,
} from "@claudexor/daemon";
import { Orchestrator, createCredentialExecutionObserver } from "@claudexor/orchestrator";
import { buildRegistry } from "./registry.js";
import type {
  CredentialProfile,
  RuntimeConcurrencyCaps,
  CapturedRunStart,
} from "@claudexor/schema";
import { noProjectRepoRoot } from "@claudexor/util";
import { logLine } from "./log-line.js";
import { seedProfileFingerprints } from "./model-clean-sibling.js";
import { daemonRunScopeIndex } from "./run-scope-index.js";
import type { ModelLoginReadiness } from "./model-login-readiness.js";

type OrchestratorDeps = ConstructorParameters<typeof Orchestrator>[0];

/** The orchestrator's #363 memory over the store's evidence graph (next_up parity). */
function refusalMemory(
  accounts: AccountEvidence,
  registered: () => readonly CredentialProfile[],
): NonNullable<OrchestratorDeps["preProgressRefusals"]> {
  const { observations } = accounts;
  return {
    live: () => observations.liveRefusals(),
    observations: () => {
      try {
        seedProfileFingerprints(observations, registered());
      } catch {
        /* local fingerprint seeding is best-effort ordering evidence */
      }
      return observations.live().filter((row) => row.kind !== "substituted");
    },
    fingerprints: (harnessId) => observations.fingerprintsFor(harnessId),
    bind: (harnessId, profileId) => observations.bind(harnessId, profileId),
    generation: (harnessId, profileId) => observations.generation(harnessId, profileId),
    bindingGeneration: (harness, profile) =>
      accounts.credentials.bindingGeneration(harness, profile),
    record: (value, binding) =>
      observations.recordRefusal(value, binding as AccountObservationBinding | undefined),
    clear: (harnessId, profileId, model, binding) =>
      observations.clearServed(
        harnessId,
        profileId,
        model,
        undefined,
        binding as AccountObservationBinding | undefined,
      ),
    services: accounts.services,
  };
}

/**
 * Local proof that the row a try was dispatched on is still the SAME
 * registration: identical non-null creation stamp and binding coordinates
 * (the fields `accountBindingDigest` keys service history on; label and
 * Enabled excluded). It is not an account or payer identity. A removed,
 * re-created, replaced, hand-written (no stamp) or unreadable row proves
 * nothing.
 */
function sameRegistration(
  subject: CredentialExecutionSubject,
  registered: () => readonly CredentialProfile[],
): boolean {
  const dispatched = subject.registration;
  if (subject.profileId === null || !dispatched?.created_at) return false;
  let row: CredentialProfile | undefined;
  try {
    row = registered().find(
      (profile) =>
        profile.harness_id === subject.harnessId && profile.profile_id === subject.profileId,
    );
  } catch {
    return false;
  }
  return (
    row !== undefined &&
    row.created_at === dispatched.created_at &&
    row.credential_kind === dispatched.credential_kind &&
    (row.secret_ref ?? null) === dispatched.secret_ref &&
    (row.isolation_locator ?? null) === dispatched.isolation_locator
  );
}

export function buildRunOrchestrator(args: {
  /** The store's account evidence graph (required: never a private fallback). */
  accounts: AccountEvidence;
  p: CapturedRunStart;
  delegationBudgetAuthority: OrchestratorDeps["delegationBudgetAuthority"];
  quotaStore: () => QuotaRegistry;
  /** Typed per-harness refusal while a unified-accounts migration is
   * incomplete (a crash between phases) — other harnesses keep working. */
  accountsMigrationGate?: OrchestratorDeps["accountsMigrationGate"];
  runtimeConcurrencyCaps?: RuntimeConcurrencyCaps;
  /** The store graph's dated positive login owner, shared with raw-model selection. */
  loginReadiness?: ModelLoginReadiness;
  /** The current managed registry; tests inject rows, production reads config. */
  registeredProfiles?: () => readonly CredentialProfile[];
}): Orchestrator {
  const registered =
    args.registeredProfiles ?? (() => loadConfig(noProjectRepoRoot()).global.credential_profiles);
  const readiness = args.loginReadiness;
  const { p, quotaStore } = args;
  const credentialUnusableLedger = args.accounts.unusable;
  return new Orchestrator({
    registry: buildRegistry(),
    executionDefaults: p.deferredDefaults,
    delegationBudgetAuthority: args.delegationBudgetAuthority,
    accountsMigrationGate: args.accountsMigrationGate,
    routingGoal: p.routingGoal,
    // Admission ages each window at the deciding reader (#457); display keeps read().
    quotaSnapshots: () => quotaStore().readAdmissionSnapshots(),
    accountFacts: () => quotaStore().readAccountPolicyFacts(),
    accountCreditHarnesses: creditReadmissionHarnesses(p.creditApproval),
    ...(p.creditApproval
      ? {
          accountCredits: (profile, model, config, fingerprint, requestedModel = model) => {
            const admission = creditForProfile(
              quotaStore(),
              p.creditApproval,
              profile,
              model,
              config,
              p.credentialProfileId,
              requestedModel,
              args.accounts.observations,
            );
            if (!admission) return undefined;
            return fingerprint === undefined ||
              (fingerprint &&
                (admission.harnessId === "claude"
                  ? fingerprint
                  : codexCreditPayerId(fingerprint)) === admission.payerId)
              ? admission
              : undefined;
          },
        }
      : {}),
    // The absence half of the SAME projection: `auth_revoked` is how the
    // poller reports a vendor rejecting a profile's credential, and run
    // admission is the surface that has to act on it.
    quotaAbsences: () => quotaStore().read().absences,
    credentialObserverFactory: (subject) => {
      const binding = credentialUnusableLedger.bind(subject);
      const credentialGeneration = credentialUnusableLedger.credentials;
      const claudeLogin =
        subject.harnessId === "claude" ? credentialGeneration.bindingFence("claude") : undefined;
      const codexFingerprint =
        subject.harnessId === "codex" &&
        subject.profileId !== null &&
        subject.route !== "managed_api_key" &&
        subject.registration?.credential_kind === "config_dir_login"
          ? codexAccountFingerprint(subject.registration.isolation_locator)
          : null;
      const codexPayer = codexFingerprint ? codexCreditPayerId(codexFingerprint) : undefined;
      const codexBindingGeneration = codexPayer
        ? credentialGeneration.bindingGeneration("codex", subject.profileId)
        : Number.NaN;
      const agyBindingGeneration =
        subject.harnessId === "agy"
          ? credentialUnusableLedger.credentials.bindingGeneration(
              subject.harnessId,
              subject.profileId,
            )
          : Number.NaN;
      const observer = createCredentialExecutionObserver(credentialUnusableLedger, binding);
      const maintain = (operation: () => void) => {
        try {
          operation();
        } catch (error) {
          logLine(
            logPath(),
            `account observation failed (${subject.harnessId}/${subject.profileId ?? "default"}): ${String(error)}`,
          );
        }
      };
      return {
        observe: (event) =>
          maintain(() => {
            observer.observe(event);
            // Keep existing usage/quota observations across managed login changes.
            // An invoice (Cursor) or reactive AGY 429 refusal belongs to the
            // dispatched credential, not the profile slot name: once the
            // credential generation moved, ingest a Cursor billing refusal only
            // while the registration row is unchanged, and ingest an AGY 429
            // only while BOTH the credential-binding epoch (no login/re-auth or
            // binding invalidation affecting this credential) AND the
            // registration row are unchanged so a different vendor account
            // logged into the same profile slot never inherits the prior
            // account's refusal.
            const sameProfile =
              event.credential_profile_id === undefined ||
              event.credential_profile_id === subject.profileId;
            const sameRoute =
              subject.route === null ||
              event.credential_route === undefined ||
              event.credential_route === subject.route;
            if (!sameProfile || !sameRoute) return;
            const isCursorBilling = event.payload?.["cursor_billing_refusal"] === true;
            const isAgyRateLimit = subject.harnessId === "agy" && Boolean(event.rate_limit);
            const allowedRefusal =
              (!isCursorBilling && !isAgyRateLimit) ||
              credentialUnusableLedger.current(binding) ||
              (isCursorBilling && sameRegistration(subject, registered)) ||
              (isAgyRateLimit &&
                credentialUnusableLedger.credentials.bindingGeneration(
                  subject.harnessId,
                  subject.profileId,
                ) === agyBindingGeneration &&
                sameRegistration(subject, registered));
            if (allowedRefusal) {
              // The Codex notification names a bucket, not a payer. Pass the
              // attempt's managed identity only while its binding is current.
              const payer =
                codexPayer &&
                event.payload?.["codex_credits_depleted"] === true &&
                codexBindingGeneration ===
                  credentialGeneration.bindingGeneration("codex", subject.profileId)
                  ? codexPayer
                  : claudeLogin && subject.profileId && event.type === "status"
                    ? claudeCreditOrigin(event, claudeLogin(subject.profileId))
                    : undefined;
              quotaStore().ingest(
                subject.harnessId,
                {
                  ...event,
                  ...(subject.profileId !== null
                    ? { credential_profile_id: subject.profileId }
                    : {}),
                  ...(event.credential_route === undefined && subject.route !== null
                    ? { credential_route: subject.route }
                    : {}),
                },
                payer,
              );
            }
          }),
        finish: () => maintain(() => observer.finish()),
        // The same epoch the 429 ingestion above trusts: an AGY in-call
        // continuation is sent only while this profile's credential binding
        // (login, replacement, removal of THIS row; other rows never move it)
        // is the one this execution was dispatched on. An unknown epoch (an
        // open login window) proves nothing and refuses.
        ...(subject.harnessId === "agy"
          ? {
              bindingCurrent: () =>
                Number.isFinite(agyBindingGeneration) &&
                credentialUnusableLedger.credentials.bindingGeneration(
                  subject.harnessId,
                  subject.profileId,
                ) === agyBindingGeneration,
            }
          : {}),
      };
    },
    credentialUnusable: () => credentialUnusableLedger.live(),
    credentialEvidence: credentialUnusableLedger,
    preProgressRefusals: refusalMemory(args.accounts, registered),
    runStartProbe: readiness && ((adapter, rotation) => readiness.runStartProbe(adapter, rotation)),
    reviewerPanel: p.reviewerPanel,
    reviewerModels:
      p.reviewerModels && typeof p.reviewerModels === "object" ? p.reviewerModels : undefined,
    reviewerEfforts:
      p.reviewerEfforts && typeof p.reviewerEfforts === "object" ? p.reviewerEfforts : undefined,
    runtimeConcurrencyCaps: args.runtimeConcurrencyCaps,
    // Durable process custody: the daemon's run-scope index.
    runScopes: daemonRunScopeIndex(),
  });
}
