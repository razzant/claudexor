/**
 * ONE owner for what a control-API credential mutation invalidates: the
 * doctor/status projections, the quota registry's absence pacing, and — per
 * subject — the A7 unusable-credential ledger. The per-subject half of the
 * ledger's clearing contract lives HERE (profile enable/disable/create/remove
 * and secret set/delete each void exactly the verdicts about the credential
 * they touched), while the whole-ledger clear stays with the login
 * lifecycle: claudexord's setup jobs, including Cursor profile login, at each
 * opening/closing transition. Direct Claude profile login retains its
 * documented observation gap. Clearing is
 * fail-open by contract: over-clearing costs at most one attempt rediscovering
 * a refusal. The model-substitution and pre-progress refusal ledgers clear at
 * the same sites; a secret names their subjects through the registry rows
 * whose `secret_ref` it is (an `oauth_token` row is a subscription account).
 * Every one of these clears moves the store graph's credential generation
 * FIRST and only then deletes that graph's durable last-served facts for the
 * same scope; a failed delete is logged by the graph and never skips the
 * remaining invalidations. The one exception is a mutation that keeps the row's
 * binding (the Enabled toggle): it voids the same verdicts and moves the same
 * generation, but the binding's last-served facts stay. The Cursor status cache
 * and the Claude model picker cache are dropped with the Claude auth-status LKG;
 * all three are this process's caches, so a change another process makes
 * (the direct profile login above) is not observed here. The auth-status half
 * is per login store: a Claude profile's change ends only its own store's reads
 * and grace, a secret or another harness's row none, and a change without a
 * known store (a login lifecycle, settings) every store's.
 * The Codex model and effort catalog goes with them, under the same limit.
 */
import { loadConfig } from "@claudexor/config";
import { invalidateDoctorCache } from "@claudexor/core";
import {
  canonicalProfileConfigDir,
  clearClaudeAuthStatusCache,
  clearClaudeModelProbeCache,
} from "@claudexor/harness-claude";
import { clearCodexEffortCache } from "@claudexor/harness-codex";
import { clearCursorStatusCache } from "@claudexor/harness-cursor";
import type { AccountEvidence, CredentialBindingScope, QuotaRegistry } from "@claudexor/daemon";
import type { AuthReadinessService } from "@claudexor/gateway";
import type { CredentialProfile } from "@claudexor/schema";
import { noProjectRepoRoot } from "@claudexor/util";
import { locatorIsDefaultNativeStore } from "./accounts-unified-migration.js";
import { forgetClaudeOauthRejections } from "./claude-oauth-usage.js";
import { currentCodexCreditPayer } from "./credit-admission.js";
import { invalidateStatusProjections } from "./status-projection-cache.js";
import type { CredentialStateChangeCallback } from "./setup-credential-window.js";

/** The credential a control-API mutation touched: one registered profile
 * (`keepsBinding`: its kind, locator, secret name and creation are unchanged;
 * `removedRow`: the row a removal already took out of the registry), or a
 * secret name whose subjects are resolved through the registry. */
export type CredentialMutationSubject =
  | {
      harnessId: string;
      profileId: string;
      keepsBinding?: boolean;
      removedRow?: CredentialProfile;
    }
  | { secretName: string };

/** The login store a mutation changed, as `claude auth status` reads it: a
 * Claude profile's config dir; null when no such read sees the change (a secret
 * never enters one, nor another harness's or a key or token row); undefined,
 * every store, when no subject or an unresolvable one (fail-open). */
function claudeLoginStore(subject?: CredentialMutationSubject): string | null | undefined {
  if (!subject) return undefined;
  if (!("harnessId" in subject) || subject.harnessId !== "claude") return null;
  const { profileId, removedRow } = subject;
  try {
    const row =
      removedRow ??
      loadConfig(noProjectRepoRoot()).global.credential_profiles.find(
        (profile) => profile.harness_id === "claude" && profile.profile_id === profileId,
      );
    if (row && row.credential_kind !== "config_dir_login") return null;
    return row?.isolation_locator ? canonicalProfileConfigDir(row.isolation_locator) : undefined;
  } catch {
    return undefined;
  }
}

export function bustCredentialStatusCaches(
  quotaRegistry: () => QuotaRegistry,
  accounts: AccountEvidence,
  subject?: CredentialMutationSubject,
  login?: CredentialBindingScope,
): void {
  // Auth-status keeps a short process-local LKG only to survive a transient
  // probe transport error. An explicit credential mutation invalidates it, and
  // ends the in-flight reads, of the store it changed before status/probe
  // consumers can observe that store; other stores' reads keep running.
  const loginStore = claudeLoginStore(subject);
  if (loginStore !== null) clearClaudeAuthStatusCache(loginStore);
  // The Claude picker is cached per profile scope, whose key a login, logout or
  // new secret keeps while changing the account behind it (#572).
  clearClaudeModelProbeCache();
  // The Codex catalog is cached per home, whose key a login or new credential
  // keeps while changing the account behind it (#610).
  clearCodexEffortCache();
  // Cursor reuses a recent positive status answer; a mutation must re-ask.
  clearCursorStatusCache();
  // The quota poller's remembered vendor rejections are credential state too:
  // a login or profile change makes every remembered token worth re-asking.
  forgetClaudeOauthRejections();
  invalidateDoctorCache();
  invalidateStatusProjections();
  let agyReplacementScope: { harnessId: string; profileId?: string | null } | undefined;
  if (subject && "harnessId" in subject) {
    const { harnessId, profileId, keepsBinding } = subject;
    accounts.unusable.clearSubject(harnessId, profileId, keepsBinding);
    accounts.observations.clearSubject(harnessId, profileId, keepsBinding);
    if (!keepsBinding && harnessId === "agy") {
      agyReplacementScope = { harnessId: "agy", profileId };
    }
  } else if (subject) {
    // A secret names its subjects indirectly: profiles whose secret_ref IS this
    // name, and — for a bare managed name — the engine-default slot of whichever
    // harness reads it (adapter knowledge the daemon does not duplicate).
    // Valid agy profiles are config_dir_login only (schema forbids secret_ref)
    // and agy has no default slot, so secret mutations never retire AGY
    // reactive cooldowns.
    for (const profile of loadConfig(noProjectRepoRoot()).global.credential_profiles) {
      if (profile.secret_ref !== subject.secretName) continue;
      accounts.unusable.clearSubject(profile.harness_id, profile.profile_id);
      // Moves the row's credential generation too: a try bound to the old
      // secret neither records nor clears a mark or service fact about the new one (#363).
      accounts.observations.clearSubject(profile.harness_id, profile.profile_id);
    }
    if (!subject.secretName.includes(":")) {
      accounts.unusable.clearDefaultSubjects();
    }
  }
  // Last: the quota registry read can fail while its global generation awaits
  // recovery, so it must not skip the invalidations above.
  const quota = quotaRegistry();
  if (agyReplacementScope) quota.noteCredentialChange(agyReplacementScope);
  else if (login) quota.noteCredentialChange(undefined, login);
  else quota.noteCredentialChange();
}

/** Clear the process-wide observations after a daemon-observed login lifecycle.
 * The in-memory ledgers and generations move before the potentially failing
 * quota registry read. */
export function bustGlobalCredentialStatusCaches(
  quotaRegistry: () => QuotaRegistry,
  accounts: AccountEvidence,
): void {
  accounts.unusable.noteCredentialChange();
  accounts.observations.noteCredentialChange();
  bustCredentialStatusCaches(quotaRegistry, accounts);
}

function defaultCodexProfileId(): string | undefined {
  // An unnamed setup job still targets the ordinary registry row at the
  // managed default home. Its id is not necessarily `codex-default`.
  const rows = loadConfig(noProjectRepoRoot()).global.credential_profiles.filter(
    (row) =>
      row.harness_id === "codex" &&
      row.credential_kind === "config_dir_login" &&
      locatorIsDefaultNativeStore("codex", row.isolation_locator),
  );
  return rows.length === 1 ? rows[0]?.profile_id : undefined;
}

/** A setup job's credential-mutation window opened or closed (#363): the
 * native login may have changed the credential, whatever its exit — the
 * process-wide observations plus that harness's auth-readiness projection.
 * Credential-binding epochs stay scoped to the harness/profile that login could
 * replace. Because AGY CLI/doctor/quota interfaces do not distinguish accounts,
 * a completed started AGY login never declares an account replacement or retires
 * known `agy_rate_limit` refusals directly; instead it keeps existing blocks
 * and triggers a fresh authoritative `/quota` (`agy_command_usage`) read for
 * the applicable scope. Whatever the harness, the usage polls so far date no
 * week for the opt-in order (INV-135) until the next poll of the row. */
export function bustLoginCredentialState(
  quotaRegistry: () => QuotaRegistry,
  accounts: AccountEvidence,
  authReadiness: Pick<AuthReadinessService, "invalidate">,
  harness: string,
  profileId: string | null = null,
  loginCompleted = false,
  platform: NodeJS.Platform = process.platform,
  onRefreshError?: (error: unknown) => void,
): void {
  const loginScope =
    harness === "agy" && platform === "win32"
      ? { harnessId: "agy", profileId: null }
      : { harnessId: harness, profileId };
  authReadiness.invalidate(harness);
  accounts.unusable.noteCredentialChange(loginScope);
  accounts.observations.noteCredentialChange(loginScope);
  bustCredentialStatusCaches(quotaRegistry, accounts, undefined, loginScope);
  if (harness === "codex") {
    const quota = quotaRegistry();
    if (loginCompleted) {
      const completedProfileId = profileId ?? defaultCodexProfileId();
      if (completedProfileId) {
        const payerId = currentCodexCreditPayer(completedProfileId);
        if (payerId) quota.codexCredits.confirm(completedProfileId, payerId);
      }
    }
    for (const { target, balances } of quota.readResources()) {
      if (
        target.harness === harness &&
        target.profile_id &&
        (!profileId || target.profile_id === profileId) &&
        balances.value
      )
        quota.invalidateAccountResources({ harness, profile_id: target.profile_id });
    }
  }
  if (harness === "agy" && loginCompleted && profileId) {
    void quotaRegistry()
      .refresh({ harness: "agy", profile_id: profileId }, true)
      .catch((error) => {
        onRefreshError?.(error);
      });
  }
}

/** Bind one daemon graph. A failure to refresh keeps the known quota in force. */
export function setupLoginObserver(
  graph: { quota: QuotaRegistry; accounts: AccountEvidence },
  readiness: Pick<AuthReadinessService, "invalidate">,
  log: (message: string) => void,
): CredentialStateChangeCallback {
  return (harness, profile, completed) =>
    bustLoginCredentialState(
      () => graph.quota,
      graph.accounts,
      readiness,
      harness,
      profile,
      completed,
      process.platform,
      () => log("Post-login quota refresh failed; existing evidence is unchanged."),
    );
}
