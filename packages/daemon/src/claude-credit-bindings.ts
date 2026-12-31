import { randomUUID } from "node:crypto";
import {
  QUOTA_FRESHNESS_TTL_MS,
  ordinaryClaudeWindow,
  claudeCreditFamily,
  includedClaudeFableWindow,
  isClaudeOrganizationSpendingDenial,
  type AccountResourceTarget,
  ClaudeCreditPoll,
  type HarnessEvent,
  type QuotaConstraint,
  type QuotaSnapshot,
} from "@claudexor/schema";
import { CLAUDE_CREDIT_RETIREMENT, CreditRetirements } from "./credit-retirement.js";
import type { CodexCreditBindingsOptions } from "./codex-credit-bindings.js";
import type { QuotaRefreshResult, QuotaResourcePoll } from "./quota-poll-lanes.js";
import type { EventLedger } from "./store-contracts.js";

// One private fold slot for all live organization denials. A profile can
// disappear without clearing a denial that still applies to another member.
export const CLAUDE_ORGANIZATION_DENIALS = "quota.claude.organization_denials";
export const ClaudeOrganizationDenials = ClaudeCreditPoll.pick({
  organizationId: true,
  observedAt: true,
}).array();
export type ClaudeOrganizationDenials = ReturnType<typeof ClaudeOrganizationDenials.parse>;

const principal = ClaudeCreditPoll.pick({ payerId: true, organizationId: true }).nullable();
/** Runtime only. A replaced login may still report its own payer's refusal. */
export type ClaudeCreditLaunch = {
  profileId: string;
  principal: ReturnType<typeof principal.parse>;
  current: boolean;
};

type Binding = ClaudeCreditPoll & {
  generation: number;
  creditPlan: string | null;
  fableUntil: number;
  revisionScope: string;
  funding: "prepaid" | "team" | null;
  spent: QuotaConstraint[];
};

const current = (at: string, now: number) => {
  const age = now - Date.parse(at);
  return age >= 0 && age <= QUOTA_FRESHNESS_TTL_MS;
};

function contradicts(later: QuotaConstraint, earlier: QuotaConstraint) {
  return (
    earlier.id === later.id &&
    (later.used_ratio !== 1 ||
      Date.parse(later.resets_at ?? "") !== Date.parse(earlier.resets_at ?? ""))
  );
}

/** The cap is always necessary. A Team member can attempt Extra usage
 * against the remaining allowance when the organization's balance is not
 * visible. A reported empty balance is never permission to try. */
function funding(
  row: QuotaResourcePoll,
  proof: ClaudeCreditPoll,
  plan: string | null,
  now: number,
): Binding["funding"] {
  const { spending, balances } = row;
  const extra = spending?.value?.length === 1 ? spending.value[0] : null;
  if (
    !proof.spendingAllowed ||
    proof.organizationBlocked ||
    spending?.source !== "claude_oauth_usage" ||
    spending.freshness !== "fresh" ||
    spending.observed_at !== proof.observedAt ||
    spending.last_attempt_at !== proof.observedAt ||
    spending.last_error !== null ||
    extra?.id !== "extra_usage" ||
    extra.enabled !== true ||
    extra.reason !== null ||
    extra.used === null ||
    extra.limit === null ||
    !(Number(extra.used) >= 0 && Number(extra.used) < Number(extra.limit)) ||
    !Number.isFinite(Number(extra.limit))
  )
    return null;
  if (!balances?.value && !proof.prepaidAt && plan === "team") return "team";
  const prepaid = balances?.value?.length === 1 ? balances.value[0] : null;
  if (
    proof.prepaidAt &&
    current(proof.prepaidAt, now) &&
    proof.prepaidAt >= proof.observedAt &&
    balances?.source === "claude_prepaid" &&
    balances.freshness === "fresh" &&
    balances.observed_at === proof.prepaidAt &&
    balances.last_attempt_at === proof.prepaidAt &&
    balances.last_error === null &&
    prepaid?.id === "prepaid" &&
    prepaid.has_balance === true &&
    Number.isFinite(Number(prepaid.amount)) &&
    Number(prepaid.amount) > 0 &&
    (!extra.currency || !prepaid.currency || extra.currency === prepaid.currency)
  )
    return "prepaid";
  return null;
}

/** Only live, accepted primary polls supply authority. The resource projection
 * merges facets from different reads, so it can never be a funding source. */
export class ClaudeCreditBindings {
  readonly retirements: CreditRetirements;
  private readonly bindings = new Map<string, Binding>();
  // Retain denials across replacement polls and late completions. A poll
  // started before the refusal cannot restore a positive reading.
  private readonly denials = new Map<string, number>();
  private readonly organizationDenials = new Map<string, number>();
  private denialsChanged = false;

  constructor(
    readonly now: () => number,
    readonly options: CodexCreditBindingsOptions | undefined,
    private readonly journal: EventLedger,
  ) {
    this.retirements = new CreditRetirements(
      CLAUDE_CREDIT_RETIREMENT,
      journal,
      options?.onClaudeBinding,
      options?.log,
    );
  }

  private generation(profileId: string) {
    return this.options?.unusable?.credentials.bindingGeneration("claude", profileId) ?? 0;
  }

  // A paced sibling's intact spent window still binds until its reset.
  // It can never fund a send once its payer's own five minutes expire.
  read(profileId: string, sibling = false) {
    const proof = this.bindings.get(profileId);
    return proof &&
      !this.retirements.pending(profileId) &&
      (sibling
        ? Date.parse(proof.observedAt) <= this.now()
        : current(proof.observedAt, this.now())) &&
      proof.generation === this.generation(profileId)
      ? proof
      : undefined;
  }

  confirm(profileId: string, payerId: string) {
    if (this.bindings.get(profileId)?.payerId !== payerId) this.bindings.delete(profileId);
    const ok = this.retirements.confirm(profileId, payerId);
    if (!ok) this.bindings.delete(profileId);
    return ok;
  }

  invalidate({ harness, profile_id }: AccountResourceTarget) {
    if (harness !== "claude") return;
    if (profile_id === null) this.bindings.clear();
    else this.bindings.delete(profile_id);
  }

  private deny(key: string, at: number) {
    this.denials.set(key, Math.max(this.denials.get(key) ?? 0, at));
  }

  restoreDenials(rows: ClaudeOrganizationDenials) {
    const now = this.now();
    this.organizationDenials.clear();
    for (const { organizationId, observedAt } of rows)
      if (current(observedAt, now))
        this.organizationDenials.set(organizationId, Date.parse(observedAt));
  }

  private denyOrganization(id: string, at: number) {
    if (at <= (this.organizationDenials.get(id) ?? -Infinity)) return;
    this.organizationDenials.set(id, at);
    this.denialsChanged = true;
  }

  private saveDenials() {
    if (!this.denialsChanged) return;
    const rows: ClaudeOrganizationDenials = Array.from(
      this.organizationDenials,
      ([organizationId, at]) => ({
        organizationId,
        observedAt: new Date(at).toISOString(),
      }),
    );
    try {
      this.journal.append(CLAUDE_ORGANIZATION_DENIALS, rows);
      this.denialsChanged = false;
    } catch {
      // Keep the live veto and retry it with its original time on the next poll.
      this.options?.log?.(
        "Could not save Claude organization denials for restart. The next poll will retry.",
      );
    }
  }

  record(
    batch: Required<QuotaRefreshResult>,
    accepted: readonly QuotaSnapshot[],
    unchanged?: (profileId: string) => boolean,
  ) {
    const now = this.now();
    for (const [key, at] of this.denials)
      if (now - at > QUOTA_FRESHNESS_TTL_MS) this.denials.delete(key);
    for (const [key, at] of this.organizationDenials) {
      if (now - at <= QUOTA_FRESHNESS_TTL_MS) continue;
      this.organizationDenials.delete(key);
      this.denialsChanged = true;
    }
    const touched = new Set<string>();
    for (const { subject } of [...batch.snapshots, ...batch.absences])
      if (subject.harness === "claude" && subject.subject_id) touched.add(subject.subject_id);
    for (const row of batch.resources)
      if (row.target.harness === "claude" && row.target.profile_id)
        touched.add(row.target.profile_id);
    for (const id of touched) {
      if (unchanged && !unchanged(id)) {
        this.bindings.delete(id);
        continue;
      }
      const previous = this.bindings.get(id);
      const absence = batch.absences.find(
        ({ subject }) => subject.harness === "claude" && subject.subject_id === id,
      );
      if (
        previous &&
        absence &&
        ["rate_limited", "poll_paced", "probe_skipped_rate_limited"].includes(absence.reason) &&
        !batch.snapshots.some((s) => s.subject.harness === "claude" && s.subject.subject_id === id)
      ) {
        previous.funding = null;
        continue;
      }
      this.bindings.delete(id);
      const rows = batch.resources.filter(
        (r) => r.target.harness === "claude" && r.target.profile_id === id,
      );
      const row = rows.length === 1 ? rows[0] : undefined;
      const proof = row?.claude_credit;
      if (!row || !proof || !current(proof.observedAt, now)) continue;
      // Even a replacement with no money or no usable windows retires A.
      if (!this.confirm(id, proof.payerId)) continue;
      const at = Date.parse(proof.observedAt);
      if (proof.organizationBlocked) this.denyOrganization(proof.organizationId, at);
      if (!proof.spendingAllowed) this.deny(proof.payerId, at);
      const polls = accepted.filter(
        (p) =>
          p.subject.harness === "claude" &&
          p.subject.credential_route === "vendor_native" &&
          p.subject.subject_id === id &&
          p.source === "claude_oauth_usage",
      );
      const poll = polls.length === 1 ? polls[0] : undefined;
      if (!poll || poll.freshness !== "fresh" || poll.observed_at !== proof.observedAt || absence)
        continue;
      const generation = this.generation(id);
      const same = previous?.payerId === proof.payerId && previous.generation === generation;
      const plan = poll.subject.plan_label;
      this.bindings.set(id, {
        ...proof,
        generation,
        // An unsupported plan can still prove a spent sibling or identify an old grant.
        creditPlan: plan && ["max", "ultra", "team", "pro"].includes(plan) ? plan : null,
        fableUntil: Date.parse(
          poll.constraints.find(
            (c) =>
              proof.fableWeek &&
              includedClaudeFableWindow(c, poll.subject.plan_label, "fable") &&
              c.used_ratio !== null &&
              c.used_ratio > 0,
          )?.resets_at ?? "",
        ),
        revisionScope: same ? previous.revisionScope : randomUUID(),
        funding: funding(row, proof, poll.subject.plan_label, now),
        spent: poll.constraints.filter(
          (c) =>
            c.used_ratio === 1 &&
            c.resets_at &&
            ((ordinaryClaudeWindow(c) && proof.ordinarySpent.some((id) => id === c.id)) ||
              (proof.fableWeek === "spent" && includedClaudeFableWindow(c, plan, "fable"))),
        ),
      });
    }
    this.saveDenials();
  }

  /** False also withholds the old login's windows, cooldowns and diagnostics
   * from the replacement profile. A launch can veto, never create a binding. */
  observe(event: HarnessEvent, launch?: ClaudeCreditLaunch): boolean {
    const id = event.credential_profile_id;
    if (!id || event.credential_route !== "vendor_native") return true;
    if (event.credential_source && event.credential_source !== "native_session") return true;
    if (launch && (launch.profileId !== id || !principal.safeParse(launch.principal).success))
      return false;
    const binding = this.bindings.get(id);
    // An unknown launch identity must not borrow a later poll's payer.
    const owner = launch ? launch.principal : binding;
    const sameLogin =
      !launch || (launch.current && (!binding || !owner || owner.payerId === binding.payerId));
    const observed = Date.parse(event.ts);
    const at = Number.isFinite(observed) ? Math.min(observed, this.now()) : this.now();
    const codes = event.account_usage?.map(({ code }) => code) ?? [];
    const organization = codes.some(isClaudeOrganizationSpendingDenial);
    if (organization && owner) {
      this.denyOrganization(owner.organizationId, at);
      this.saveDenials();
    }
    if (
      organization ||
      codes.some(
        (code) =>
          ![
            "allowed",
            "allowed_warning",
            "overage_status",
            "is_using_overage",
            "overage_disabled_reason",
          ].includes(code),
      ) ||
      event.status?.error_category === "billing_error" ||
      event.payload?.native_notification === "fast-mode-overage-rejected" ||
      (event.rate_limit &&
        !event.rate_limit.applies_to_models?.length &&
        !event.rate_limit.applies_to_model_prefixes?.length)
    ) {
      if (owner) this.deny(owner.payerId, at);
      else if (sameLogin) this.deny("profile:" + id, at);
    }
    return sameLogin;
  }

  /** A stream cannot re-open paid admission. A conflicting newer reading
   * invalidates the spent window until another primary poll confirms it. */
  observeWindow(snapshot: QuotaSnapshot) {
    const id = snapshot.subject.subject_id;
    if (
      snapshot.subject.harness !== "claude" ||
      !id ||
      snapshot.subject.credential_route !== "vendor_native"
    )
      return;
    const proof = this.bindings.get(id);
    if (!proof || Date.parse(snapshot.observed_at) < Date.parse(proof.observedAt)) return;
    if (
      snapshot.source === "claude_oauth_usage" ||
      snapshot.constraints.some((c) => proof.spent.some((w) => contradicts(c, w)))
    )
      this.bindings.delete(id);
  }

  spent(
    profileId: string,
    snapshots: readonly QuotaSnapshot[],
    model: string | null,
    sibling = false,
  ) {
    const proof = this.read(profileId, sibling);
    if (!proof) return false;
    const now = this.now();
    return snapshots.some(
      (s) =>
        s.source === "claude_oauth_usage" &&
        s.subject.harness === "claude" &&
        s.subject.credential_route === "vendor_native" &&
        s.subject.subject_id === profileId &&
        s.observed_at === proof.observedAt &&
        (s.freshness === "fresh" || (sibling && s.freshness === "stale")) &&
        proof.spent.some(
          (w) =>
            Date.parse(w.resets_at!) > now &&
            // An event can arrive during the HTTP read, even before the
            // first binding exists. It can disprove this window, never fund it.
            !snapshots.some(
              (other) =>
                other.source !== "claude_oauth_usage" &&
                other.subject.harness === "claude" &&
                other.subject.credential_route === "vendor_native" &&
                other.subject.subject_id === profileId &&
                Date.parse(other.observed_at) >= Date.parse(proof.observedAt) &&
                other.constraints.some((c) => contradicts(c, w)),
            ) &&
            s.constraints.some(
              (c) =>
                (ordinaryClaudeWindow(c) ||
                  includedClaudeFableWindow(c, s.subject.plan_label, model)) &&
                c.id === w.id &&
                c.used_ratio === 1 &&
                c.resets_at === w.resets_at,
            ),
        ),
    );
  }

  independent(profileId: string, snapshots: readonly QuotaSnapshot[], model: string | null) {
    const proof = this.read(profileId);
    return snapshots
      .filter(
        (s) =>
          s.subject.harness === "claude" &&
          s.subject.credential_route === "vendor_native" &&
          s.subject.subject_id === profileId,
      )
      .map((s) => ({
        ...s,
        constraints: s.constraints.filter(
          (c) =>
            !(
              ordinaryClaudeWindow(c) || includedClaudeFableWindow(c, s.subject.plan_label, model)
            ) ||
            (s.source !== "claude_oauth_usage" && s.source !== "claude_rate_limit_event") ||
            !proof?.spent.some(
              (w) => w.id === c.id && Date.parse(w.resets_at!) === Date.parse(c.resets_at ?? ""),
            ),
        ),
      }));
  }

  coverage(profileId: string, model: string | null) {
    const proof = this.read(profileId);
    if (!proof) return "paired_poll_unavailable";
    if (!proof.creditPlan) return "subscription_unconfirmed";
    // A Team label does not distinguish seat tiers. A dated, started
    // included Fable week is direct evidence for that particular seat.
    if (
      claudeCreditFamily(model) === "fable" &&
      (proof.creditPlan === "pro" ||
        (proof.creditPlan === "team" && !(proof.fableUntil > this.now())))
    )
      return "model_allowance_unconfirmed";
    if (proof.scopedDenial) return "quota_blocked";
    const organizationDeniedAt = this.organizationDenials.get(proof.organizationId) ?? -Infinity;
    if (
      !proof.spendingAllowed ||
      organizationDeniedAt >= Date.parse(proof.observedAt) ||
      ["profile:" + profileId, proof.payerId].some(
        (key) => (this.denials.get(key) ?? 0) >= Date.parse(proof.observedAt),
      )
    )
      return "provider_spending_blocked";
    if (proof.funding === "team" && this.now() - organizationDeniedAt <= QUOTA_FRESHNESS_TTL_MS)
      return "provider_spending_blocked";
    if (!proof.funding) return "prepaid_balance_unconfirmed";
    return null;
  }
}
