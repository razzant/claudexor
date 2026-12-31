import { creditProfileBinding } from "@claudexor/config";
import { credentialMutationWindowOpen } from "@claudexor/core";
import type { QuotaRegistry } from "@claudexor/daemon";
import { claudeCreditIdentity } from "@claudexor/harness-claude";
import {
  accountPoolRows,
  AccountRules,
  applicableCredentialUnusable,
  profileHeadroomBreach,
} from "@claudexor/orchestrator";
import {
  claudeCreditFamily,
  claudeModelBase,
  ordinaryClaudeWindow,
  quotaSnapshotAvailability,
  quotaWindowFreshness,
  type CredentialProfile,
  type GlobalConfig,
  type QuotaAdmissionSnapshot,
} from "@claudexor/schema";

/** Local to one synchronous GET or decision. No file read or positive
 * verdict is reused across an await, between requests, or at dispatch. */
export function claudeCreditView(
  registry: QuotaRegistry,
  model: string | null,
  live: GlobalConfig,
  captured?: GlobalConfig,
  requestedModel = model,
  binding?: CredentialProfile,
) {
  const credits = registry.claudeCredits;
  const now = credits.now();
  const snapshots = registry.readAdmissionSnapshots(now);
  const readings = new Map<string, QuotaAdmissionSnapshot[]>();
  for (const snapshot of snapshots) {
    const { harness, subject_id: id, credential_route } = snapshot.subject;
    if (harness !== "claude" || !id || credential_route !== "vendor_native") continue;
    if (!readings.has(id)) readings.set(id, []);
    readings.get(id)!.push(snapshot);
  }
  const facts = registry.readAccountPolicyFacts(now);
  const ids = new Map<string, string | null>();
  function payer(profile: CredentialProfile) {
    const locator = profile.isolation_locator;
    if (!locator || credentialMutationWindowOpen("claude", profile.profile_id)) return null;
    if (!ids.has(locator)) ids.set(locator, claudeCreditIdentity(locator)?.payerId ?? null);
    return ids.get(locator)!;
  }

  // The whole automatic pool, independent of readiness and which rows the
  // operation already tried. A pin adds its own row, it never removes peers.
  const pool = new Map<string, CredentialProfile>();
  let conflict = false;
  const settings = (captured && captured !== live ? [captured, live] : [live]).map((config) => {
    const harness = config.harnesses.claude;
    const policy = harness?.profile_policy;
    const rows = accountPoolRows(config.credential_profiles, "claude");
    const rules = new AccountRules({
      harnessId: "claude",
      registry: config.credential_profiles,
      policy,
      facts,
    });
    for (const row of rows) {
      const id = row.profile_id;
      if (rules.of(id).excluded || !rules.eligibleForAuto(id, binding?.profile_id)) continue;
      const prior = pool.get(id) ?? (id === binding?.profile_id ? binding : undefined);
      if (prior && creditProfileBinding(prior) !== creditProfileBinding(row)) conflict = true;
      pool.set(id, row);
    }
    return {
      config,
      harness,
      policy,
      rules,
      rows: new Map(rows.map((row) => [row.profile_id, row])),
    };
  });

  function paired(row: CredentialProfile, sibling = false) {
    const proof = credits.read(row.profile_id, sibling);
    return row.credential_kind === "config_dir_login" &&
      proof?.registration === creditProfileBinding(row)
      ? proof
      : undefined;
  }

  // A picker resolves default/best for one login only. A different login
  // might serve that selector on another family, so only an account-wide
  // spent window can settle its quota for an unresolved selector.
  const peerModel = claudeCreditFamily(requestedModel) === claudeCreditFamily(model) ? model : null;
  let exhausted: boolean | undefined;
  function poolSpent(payingId: string) {
    // First check the in-memory evidence. A missing window should not cause
    // a synchronous scan of login files for each candidate the selector tries.
    for (const [id, row] of pool) {
      const target = id === payingId ? model : peerModel;
      if (!paired(row, true) || !credits.spent(id, readings.get(id) ?? [], target, true))
        return false;
    }
    for (const [id, row] of pool) if (credits.read(id, true)?.payerId !== payer(row)) return false;
    return true;
  }

  const unusable = credits.options?.unusable;
  const refusals = unusable?.live();
  const quota = unusable && {
    snapshots,
    absences: registry.read().absences,
    honored: unusable.honored(),
  };
  function blocked(id: string, rows: readonly QuotaAdmissionSnapshot[], target = model) {
    const request = { model: target, requestKind: "text" as const, now: new Date(now) };
    return (
      profileHeadroomBreach(rows, "claude", id, 1, target, "text", now) ||
      rows.some((s) => quotaSnapshotAvailability(s, request).state !== "available")
    );
  }

  // The five-hour and seven-day windows must both show headroom. One
  // partial reading or an undated spent window cannot establish that.
  function remaining(rows: readonly QuotaAdmissionSnapshot[], observedAt: string) {
    const poll = rows.find(
      (s) => s.source === "claude_oauth_usage" && s.observed_at === observedAt,
    );
    if (!poll) return false;
    const ordinary = poll.constraints.filter(ordinaryClaudeWindow);
    return (
      new Set(ordinary.map((c) => c.id)).size === 2 &&
      ordinary.every(
        (c) =>
          c.used_ratio !== null &&
          c.used_ratio < 1 &&
          quotaWindowFreshness(poll, c, now) === "fresh",
      )
    );
  }

  function problem(profile: CredentialProfile, pinned = false) {
    const id = profile.profile_id;
    // A provisional alias still requires a confirmed family at each physical gate.
    if (
      model &&
      !claudeCreditFamily(model) &&
      !["default", "best"].includes(claudeModelBase(model)!)
    )
      return "model_allowance_unconfirmed";
    for (const { config, harness, policy, rules, rows } of settings) {
      if (config.routing.paid_fallback === "never") return "paid_fallback_disabled";
      const selected = rows.get(id);
      if (
        harness?.enabled === false ||
        !selected ||
        creditProfileBinding(selected) !== creditProfileBinding(profile)
      )
        return "profile_disabled";
      if ((policy?.headroom_threshold ?? 1) < 1 || rules.of(id).weeklyKeepPercent)
        return "owner_reserve";
      if (!pinned && (policy?.skip_extra_usage || rules.of(id).excluded))
        return "automatic_use_excluded";
    }
    if (conflict) return "paired_poll_unavailable";
    const proof = paired(profile);
    if (!proof || proof.payerId !== payer(profile)) return "included_usage_unconfirmed";
    const own = readings.get(id) ?? [];
    const hold = credits.coverage(id, model);
    if (hold === "subscription_unconfirmed" || hold === "model_allowance_unconfirmed") return hold;
    if (hold === "quota_blocked") return hold;
    const spent = credits.spent(id, own, model);
    if (!spent && !remaining(own, proof.observedAt)) return "included_usage_unconfirmed";
    // Only the resolution proves coverage. An independent refusal of either
    // the selector or its resolution still stops the send.
    const independent = credits.independent(id, own, model);
    const selector = model === null ? null : (requestedModel ?? "default");
    for (const target of new Set([model, selector])) {
      if (blocked(id, independent, target)) return "quota_blocked";
      const dead =
        quota &&
        refusals &&
        applicableCredentialUnusable(profile, {
          route: "vendor_native",
          model: target,
          unusable: refusals,
          quota,
        });
      if (dead) return dead.code;
    }
    if (!spent) return "included_usage_remaining";
    if (hold) return hold;
    const allSpent = peerModel === model ? (exhausted ??= poolSpent(id)) : poolSpent(id);
    return allSpent ? null : "pool_not_exhausted";
  }
  return { payer, problem };
}
