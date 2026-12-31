import { credentialMutationWindowOpen } from "@claudexor/core";
import {
  ACCOUNT_RESOURCE_FACETS,
  AccountResourcesInvalidated,
  AccountSpending,
  ContentHash,
  QUOTA_FRESHNESS_TTL_MS,
  USAGE_CONFIRMED_AT,
  quotaSourceTraits,
  type AccountPolicyFact,
  type AccountTarget,
  type QuotaAdmissionSnapshot,
  type QuotaSnapshot,
} from "@claudexor/schema";
import { hashJson } from "@claudexor/util";
import type { CredentialBindingScope } from "./credential-generation.js";
import type { QuotaRefreshResult, QuotaResourcePoll } from "./quota-poll-lanes.js";
import type { EventLedger } from "./store-contracts.js";

export const POLICY_POLL = "quota.policy.poll";
/** One internal record per row. No payer id, money, grant id or authorization. */
export const PolicyPoll = AccountResourcesInvalidated.extend({
  binding: ContentHash.regex(/^sha256:[a-f0-9]{64}$/).optional(),
  extra: AccountSpending.shape.enabled.unwrap().optional(),
  expiries: AccountResourcesInvalidated.shape.observed_at.array().optional(),
  /** When the row's own usage poll last repeated the figures the journal has. */
  usage_at: AccountResourcesInvalidated.shape.observed_at.optional(),
});
export type PolicyPoll = ReturnType<typeof PolicyPoll.parse>;
type Payer = NonNullable<QuotaRefreshResult["codexCreditPayers"]>[number];
const key = ({ harness, profile_id }: AccountTarget) => JSON.stringify([harness, profile_id]);
const allowance = (digest: string) => hashJson(["claudexor/allowance/v1", "codex", digest]);

/** A workspace or a precheck alone never establishes a common allowance. */
function confirmedBinding(poll: QuotaSnapshot | undefined, proofs: readonly Payer[]) {
  if (poll?.source !== "codex_app_server" || poll.freshness !== "fresh") return;
  const payer = proofs.find(
    (proof) =>
      proof.profileId === poll.subject.subject_id &&
      proof.observedAt === poll.observed_at &&
      typeof proof.ordinaryUsageAllowed === "boolean",
  );
  return payer?.payerId?.trim() ? allowance(payer.payerId) : undefined;
}

/** The registered row whose own usage poll gave this reading. */
export function usagePollRow({ subject, source }: QuotaSnapshot): AccountTarget | undefined {
  const { harness, subject_id, credential_route } = subject;
  const { vendorAuthenticated, refreshDemandHarness } = quotaSourceTraits(source);
  return subject_id &&
    credential_route === "vendor_native" &&
    vendorAuthenticated &&
    refreshDemandHarness === harness
    ? { harness, profile_id: subject_id }
    : undefined;
}

/** The source's unmerged grant program has its own successful read, even when
 * the separate 5h refill failed or the merged inventory retains an old refill. */
function weeklyGrants(row: QuotaResourcePoll, at: number): string[] | undefined {
  const { resets, resets_resolved_ids } = row;
  const claude = row.target.harness === "claude";
  const id = claude ? "claude_granted" : "codex_granted";
  if (
    !resets?.observed_at ||
    resets.source !== (claude ? "claude_oauth_usage" : "codex_app_server") ||
    (resets_resolved_ids && !resets_resolved_ids.includes(id)) ||
    (Date.parse(resets.observed_at) !== at &&
      !(claude && resets_resolved_ids?.includes("claude_session_refill"))) ||
    ((resets.last_error || resets.freshness !== "fresh") &&
      !(claude && resets.last_error === "refill_read_failed" && resets_resolved_ids?.includes(id)))
  )
    return;
  const offer = resets.value?.find((item) => item.id === id);
  // Only an explicit empty inventory can disprove another login's grant
  // without reporting any usable dates of its own.
  if (!claude && resets.value?.length === 0) return [];
  if (offer?.kind !== "granted_reset") return;
  if (offer.available_count === 0) return [];
  const active = claude ? row.claude_active_grants : undefined;
  if (
    offer.weekly_limit_applies ||
    offer.eligible === false ||
    (!active && offer.usable_now === false) ||
    (claude && offer.eligible !== true) ||
    (offer.resets_at && Date.parse(offer.resets_at) > at)
  )
    return;
  const expiries = (offer.grants ?? []).flatMap((grant, index) =>
    (active ? active[index] === true : grant.usable_now === true) &&
    (grant.available_count ?? 0) > 0 &&
    grant.clears.includes(claude ? "seven_day" : "codexRateLimits") &&
    (!grant.starts_at || Date.parse(grant.starts_at) <= at) &&
    grant.expires_at &&
    Date.parse(grant.expires_at) > at
      ? [grant.expires_at]
      : [],
  );
  return expiries.length ? expiries : undefined;
}

/** Facts from ordinary usage polls only. The credential-generation fence
 * already excludes in-flight logins. Resets can occur inside a cycle, even
 * in the same millisecond as its request or before a source stamps a result. */
export class AccountPolicyPolls {
  private readonly rows = new Map<string, PolicyPoll>();
  private readonly resetInCycle = new Map<string, string>();
  private readonly unsaved = new Set<string>();
  private readonly legacySpending = new WeakSet<PolicyPoll>();
  /** Polls with the figures the journal already has. It takes only the time of these. */
  readonly repeats = new WeakSet<QuotaSnapshot>();

  constructor(private readonly log?: (line: string) => void) {}

  startCycle(): void {
    this.resetInCycle.clear();
  }

  private resetDuringPoll(harness: string, profile_id: string | null): boolean {
    return profile_id !== null && this.resetInCycle.has(key({ harness, profile_id }));
  }

  /** Retain the result and any live blocks as history. A poll already
   * underway at reset cannot renew freshness or establish a credit proof. */
  markHistorical(batch: Required<QuotaRefreshResult>, now: number): PolicyPoll[] {
    if (!this.resetInCycle.size) return [];
    const aliases: PolicyPoll[] = [];
    // A first reply can prove membership after the reset. Extend the fence
    // before any usage, balances or credit evidence in this batch is accepted.
    for (const poll of batch.snapshots) {
      const target = usagePollRow(poll);
      if (!target || target.harness !== "codex" || this.resetInCycle.has(key(target))) continue;
      const binding = confirmedBinding(poll, batch.codexCreditPayers);
      const cutoff = binding && this.resetInCycle.get(binding);
      if (!cutoff) continue;
      this.resetInCycle.set(key(target), cutoff);
      const previous = this.rows.get(key(target));
      const at = Date.parse(poll.observed_at);
      if (
        at <= now &&
        (!previous || at >= Date.parse(previous.observed_at)) &&
        !credentialMutationWindowOpen(target.harness, target.profile_id, "account_policy")
      )
        aliases.push({ version: 1, target, binding, observed_at: cutoff });
    }
    for (const poll of batch.snapshots)
      if (this.resetDuringPoll(poll.subject.harness, poll.subject.subject_id))
        poll.freshness = "stale";
    for (const row of batch.resources) {
      if (!this.resetDuringPoll(row.target.harness, row.target.profile_id)) continue;
      for (const facet of ACCOUNT_RESOURCE_FACETS)
        if (row[facet]?.value != null) row[facet].freshness = "stale";
    }
    batch.codexCreditPayers = batch.codexCreditPayers.filter(
      ({ profileId }) => !this.resetDuringPoll("codex", profileId),
    );
    return aliases;
  }

  set(row: PolicyPoll, fromResources = false): void {
    this.rows.set(key(row.target), row);
    if (fromResources) this.legacySpending.add(row);
  }

  delete(target: AccountTarget): void {
    this.rows.delete(key(target));
    this.unsaved.delete(key(target));
  }

  has(target: AccountTarget): boolean {
    return this.rows.has(key(target));
  }

  group(target: AccountTarget): AccountTarget[] {
    const binding = this.rows.get(key(target))?.binding;
    if (!binding) return [target];
    return [...this.rows.values()]
      .filter((row) => row.target.harness === target.harness && row.binding === binding)
      .map((row) => row.target);
  }

  reset(target: AccountTarget, observed_at: string): void {
    const row = this.rows.get(key(target));
    this.resetInCycle.set(key(target), observed_at);
    if (row?.binding) this.resetInCycle.set(row.binding, observed_at);
    if (row) this.set({ ...row, observed_at, expiries: undefined }, this.legacySpending.has(row));
  }

  /** A changed login no longer proves identity. Its former peers keep their
   * own bindings, but no grant from before the change earns priority. */
  login(journal: EventLedger, scope: NonNullable<CredentialBindingScope>, observed_at: string) {
    const { harnessId: harness, profileId } = scope;
    const changed = profileId && this.rows.get(key({ harness, profile_id: profileId }));
    const records: PolicyPoll[] = [];
    for (const row of this.rows.values()) {
      const { target, binding } = row;
      if (target.harness !== harness) continue;
      const mark = { version: 1 as const, target, observed_at };
      if (!profileId || target.profile_id === profileId) records.push(mark);
      else if (binding && changed && changed.binding === binding)
        records.push({ ...mark, binding, usage_at: row.usage_at });
      // An unnamed setup job records no locator. Preserve the unaffected
      // legacy switches once, while the observer still knows the exact row.
      else if (this.legacySpending.has(row)) records.push({ ...row });
    }
    for (const row of records) {
      this.set(row);
      this.unsaved.add(key(row.target));
    }
    this.save(journal);
  }

  /** Login is already effective. A failed marker must not interrupt credit
   * retirement. Retry the current row, never an overwritten or removed mark. */
  save(journal: EventLedger) {
    if (!this.unsaved.size) return;
    try {
      journal.appendBatch(
        [...this.unsaved].map((id) => ({ type: POLICY_POLL, payload: this.rows.get(id)! })),
      );
      this.unsaved.clear();
    } catch {
      this.log?.("Could not save account policy invalidation after login; will retry.");
    }
  }

  observation(
    row: QuotaResourcePoll,
    poll: QuotaSnapshot | undefined,
    proofs: readonly Payer[],
    now: number,
    cutoff?: string,
  ): PolicyPoll | undefined {
    const { harness, profile_id } = row.target;
    const repeated = poll?.freshness === "fresh" && this.repeats.has(poll);
    if (!profile_id || (harness !== "claude" && harness !== "codex" && !repeated)) return;
    if (credentialMutationWindowOpen(harness, profile_id, "account_policy")) return;
    const target = { harness, profile_id };
    const previous = this.rows.get(key(target));
    const { spending, resets } = row;
    const claude = harness === "claude";
    // A successful Claude usage reply may have no parseable numeric window.
    const spendRead =
      claude &&
      spending?.source === "claude_oauth_usage" &&
      spending.freshness === "fresh" &&
      spending.last_error === null &&
      spending.value !== null;
    // An unchanged legacy measurement carries the precheck too. It can
    // preserve only a binding the app-server already confirmed for this row.
    const precheck = row.codex_precheck_digest;
    const unbound =
      !claude &&
      (resets?.last_error === "not_logged_in" ||
        (resets?.source === "codex_app_server" &&
          (!poll || resets.last_error === "payer_unconfirmed")) ||
        (precheck !== undefined && (!precheck || allowance(precheck) !== previous?.binding)));
    let observed_at = poll?.observed_at ?? null;
    if (!observed_at && unbound && resets)
      observed_at = resets.observed_at ?? resets.last_attempt_at;
    if (!observed_at && spendRead) observed_at = spending.observed_at;
    if (!observed_at && claude && resets?.source === "claude_oauth_usage")
      observed_at = spending?.last_attempt_at ?? resets.observed_at;
    if (!observed_at || this.resetDuringPoll(harness, profile_id)) return;
    const at = Date.parse(observed_at);
    if (
      at > now ||
      (cutoff && at < Date.parse(cutoff)) ||
      (previous && at < Date.parse(previous.observed_at))
    )
      return;
    const record: PolicyPoll = { version: 1, target, observed_at };
    if (repeated) record.usage_at = observed_at;
    if (claude) {
      // Only an explicit null (a resolved empty facet) clears the switch.
      // A malformed or missing switch cannot disprove a previous setting.
      const values = spendRead && spending.observed_at === observed_at ? spending.value : null;
      const enabled =
        values?.length === 0
          ? undefined
          : (values?.find(({ id }) => id === "extra_usage")?.enabled ?? previous?.extra);
      if (typeof enabled === "boolean") record.extra = enabled;
    } else if (harness === "codex") {
      // Only the existing app-server proof checks the active user AND
      // workspace across an unchanged credential version. A legacy numeric
      // reading, a local fingerprint or a workspace id alone cannot group.
      const binding = !unbound && confirmedBinding(poll, proofs);
      if (binding) {
        record.binding = binding;
      } else if (!unbound && poll?.freshness === "fresh" && precheck && previous?.binding) {
        // No grant evidence or credit permission comes with the match.
        return { ...record, binding: previous.binding };
      }
    }
    const expiries = claude || record.binding ? weeklyGrants(row, at) : undefined;
    if (expiries && (expiries.length || record.binding)) record.expiries = expiries;
    if (previous || repeated || record.binding || record.extra !== undefined || record.expiries)
      return record;
  }

  /** A more recent confirmed inventory replaces the old deadlines of the
   * same allowance, including when it shows the last grant was spent. */
  updates(record: PolicyPoll | undefined, resets: QuotaResourcePoll["resets"]): PolicyPoll[] {
    if (!record) return [];
    if (!record.binding || !record.expiries) return [record];
    // A partial list can prove a date for this login, but cannot show
    // that the earlier grant seen by another login disappeared.
    const program = resets?.value?.find((offer) => offer.id === "codex_granted");
    const complete =
      !record.expiries.length ||
      (program?.available_count != null &&
        program.grants?.filter((grant) => grant.available_count === 1).length ===
          program.available_count);
    const updates = [record];
    for (const peer of this.rows.values()) {
      if (peer.binding !== record.binding || key(peer.target) === key(record.target)) continue;
      if (Date.parse(peer.observed_at) > Date.parse(record.observed_at))
        return [{ ...record, expiries: undefined }];
      if (
        complete &&
        peer.expiries &&
        JSON.stringify(peer.expiries) !== JSON.stringify(record.expiries)
      )
        updates.push({ ...peer, observed_at: record.observed_at, expiries: undefined });
    }
    return updates;
  }

  /** A changed poll is written in full, one with the same figures is not: after a restart its
   * reading is as old as the first of them. Tell the weekly reserve when the last one asked.
   * A reset retires the stored reading itself, and a login drops `usage_at`. */
  confirm(stored: Iterable<QuotaSnapshot>, now: number): QuotaAdmissionSnapshot[] {
    return [...stored].map((reading) => {
      const row = usagePollRow(reading);
      const at = row && this.rows.get(key(row))?.usage_at;
      if (!at || reading.freshness !== "fresh") return reading;
      const age = now - Date.parse(at);
      const current = age >= 0 && age <= QUOTA_FRESHNESS_TTL_MS;
      return current && Date.parse(at) > Date.parse(reading.observed_at)
        ? { ...reading, [USAGE_CONFIRMED_AT]: at }
        : reading;
    });
  }

  read(now: number): readonly AccountPolicyFact[] {
    const facts: AccountPolicyFact[] = [];
    const login = this.rows.size && credentialMutationWindowOpen();
    for (const { target, binding, extra, expiries, observed_at } of this.rows.values()) {
      if (
        login &&
        credentialMutationWindowOpen(target.harness, target.profile_id, "account_policy")
      )
        continue;
      const age = now - Date.parse(observed_at);
      const fact: AccountPolicyFact = { harness_id: target.harness, profile_id: target.profile_id };
      if (binding) fact.shared_key = binding;
      if (extra !== undefined) fact.extra_usage_enabled = extra;
      if (expiries && age >= 0 && age < QUOTA_FRESHNESS_TTL_MS) {
        for (const expiry of expiries)
          if (
            Date.parse(expiry) > now &&
            (!fact.bonus_expires_at || Date.parse(expiry) < Date.parse(fact.bonus_expires_at))
          )
            fact.bonus_expires_at = expiry;
      }
      if (binding || extra !== undefined || fact.bonus_expires_at) facts.push(fact);
    }
    return facts;
  }
}
