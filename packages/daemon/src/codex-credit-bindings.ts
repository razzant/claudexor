import { randomUUID } from "node:crypto";
import {
  QUOTA_FRESHNESS_TTL_MS,
  quotaWindowFreshness,
  type AccountResourceObservation,
  type AccountResourceTarget,
  type HarnessEvent,
  type QuotaAdmissionSnapshot,
  type QuotaSnapshot,
} from "@claudexor/schema";
import { isCodexCreditWindow } from "./codex-credit-admission.js";
import {
  CODEX_CREDIT_RETIREMENT,
  type CodexCreditRetirement,
  type CreditRetirement,
  type PendingCreditRetirement,
} from "./codex-credit-retirement.js";
import { codexIncludedUsageBinding, type CodexIncludedUsage } from "./codex-included-usage.js";
import type { EventLedger } from "./store-contracts.js";
import type { CredentialUnusableLedger } from "./credential-unusable-ledger.js";
import type { QuotaRefreshResult } from "./quota-poll-lanes.js";
import {
  resourceKey,
  resourceQuotaSnapshots,
  resourceSnapshots,
  writeAccountResourceSnapshot,
  type QuotaProjectionState,
} from "./quota-resources.js";

export type CodexCreditBindingObserver = (
  profileId: string,
  payerId: string,
  retirement?: CreditRetirement,
) => boolean;
export type CodexCreditBindingsOptions = {
  onBinding?: CodexCreditBindingObserver;
  currentPayer?: (profileId: string) => string | null;
  log?: (line: string) => void;
  unusable?: CredentialUnusableLedger;
};
type Payer = NonNullable<QuotaRefreshResult["codexCreditPayers"]>[number];
type Binding = Payer & {
  revisionScope: string;
  paired: boolean;
};
type CreditVeto = {
  observedAt: string;
  reason: "provider_spending_blocked" | "credits_unavailable";
};

/** A peer can disprove an older positive reading only with an explicit
 * negative from the same authenticated poll. Missing facets prove nothing. */
function creditVeto(
  { diagnostics, balances }: AccountResourceObservation,
  observedAt: string,
): CreditVeto | undefined {
  const paired = (facet: NonNullable<typeof diagnostics | typeof balances>) =>
    facet.source === "codex_app_server" &&
    facet.observed_at === observedAt &&
    facet.freshness === "fresh" &&
    facet.last_error === null;
  if (
    diagnostics &&
    paired(diagnostics) &&
    diagnostics.value?.some(({ code }) =>
      [
        "spend_control_reached",
        "workspace_member_credits_depleted",
        "workspace_owner_credits_depleted",
        "workspace_member_usage_limit_reached",
        "workspace_owner_usage_limit_reached",
      ].includes(code),
    )
  )
    return { observedAt, reason: "provider_spending_blocked" };
  if (
    balances &&
    paired(balances) &&
    balances.value?.some(
      (row) =>
        (row.id === "codex:credits" || row.id === "default:credits") &&
        row.unit === "credits" &&
        row.has_balance === false &&
        row.unlimited === false &&
        row.amount !== null &&
        /^(?:0+(?:\.0+)?|\.0+)$/.test(row.amount),
    )
  )
    return { observedAt, reason: "credits_unavailable" };
}

function freshPayer({ observedAt }: Pick<Payer, "observedAt">, now: number): boolean {
  return (
    Date.parse(observedAt) <= now &&
    quotaWindowFreshness(
      { observed_at: observedAt, freshness: "fresh" },
      { resets_at: null },
      now,
    ) === "fresh"
  );
}

/** Payer proofs for accepted native polls. Replay and the legacy quota/resource
 * wire never contain these proofs; durable consent belongs to the caller. */
export class CodexCreditBindings {
  private readonly bindings = new Map<string, Binding>();
  private readonly vetoes = new Map<string, CreditVeto>();
  private pruneVetoesAt = 0;
  private readonly retirements = new Map<
    string,
    { pending: PendingCreditRetirement; durable: boolean }
  >();
  private readonly includedUsage = new Map<string, CodexIncludedUsage>();
  private readonly depletion = new Map<string, Pick<Payer, "payerId" | "observedAt">>();

  constructor(
    private readonly projection: () => QuotaProjectionState,
    private readonly now: () => number,
    readonly options: CodexCreditBindingsOptions = {},
    private readonly journal: EventLedger,
  ) {}

  read(profileId: string) {
    const binding = this.bindings.get(profileId);
    return !this.retirements.has(profileId) && binding?.paired && freshPayer(binding, this.now())
      ? binding
      : undefined;
  }

  /** Recovery compares exact observations, not the latest permission for a row. */
  recoveryEvidence(incoming: readonly Payer[] = []) {
    return (poll: QuotaSnapshot): boolean => {
      const id = namedCodexPoll(poll);
      if (!id) return false;
      const proof = incoming.find((p) => p.profileId === id && p.observedAt === poll.observed_at);
      if (proof) return proof.ordinaryUsageAllowed === false;
      const fact = this.includedUsage.get(id);
      return fact?.denied === true && fact.observedAt === poll.observed_at;
    };
  }

  /** Prepare only identity-confirmed evidence for the exact accepted full poll. */
  includedUsageRecord(
    poll: QuotaSnapshot,
    proofs: readonly Payer[],
  ): CodexIncludedUsage | undefined {
    const profileId = namedCodexPoll(poll);
    if (!profileId || poll.freshness !== "fresh") return undefined;
    const proof = proofs.find(
      (entry) => entry.profileId === profileId && entry.observedAt === poll.observed_at,
    );
    if (!proof || typeof proof.ordinaryUsageAllowed !== "boolean" || !freshPayer(proof, this.now()))
      return undefined;
    const { observedAt } = proof;
    const denied = !proof.ordinaryUsageAllowed;
    const binding = codexIncludedUsageBinding(proof.payerId);
    const previous = this.includedUsage.get(profileId);
    if (
      !denied &&
      (!previous?.denied || previous.binding !== binding || previous.observedAt >= observedAt)
    )
      return undefined;
    return { version: 1, profileId, binding, observedAt, denied };
  }

  /** Live commit and replay share the same deny/clear projection. */
  restoreIncludedUsage(fact: CodexIncludedUsage): void {
    this.includedUsage.set(fact.profileId, fact);
  }

  projectAdmission(snapshots: readonly QuotaSnapshot[], now: number): QuotaAdmissionSnapshot[] {
    return snapshots.map((snapshot) => this.applyIncludedDenial(snapshot, now));
  }

  /** The latest confirmed included-usage denial complements a numerical
   * window, without inventing one. Never read identity for ordinary snapshots
   * or where a live spent text window makes this witness unnecessary. */
  private applyIncludedDenial(snapshot: QuotaSnapshot, now: number): QuotaAdmissionSnapshot {
    const id = namedCodexPoll(snapshot);
    if (!id) return snapshot;
    const fact = this.includedUsage.get(id);
    if (
      !fact?.denied ||
      !freshPayer(fact, now) ||
      snapshot.constraints.some(
        (c) => isCodexCreditWindow(c) && c.resets_at !== null && Date.parse(c.resets_at) > now,
      )
    )
      return snapshot;
    // A configured reader returning null cannot disprove the fresh denial.
    // In particular, a login window withholds payer proof, not the denial.
    const payer = this.options.currentPayer?.(id);
    return payer === null ||
      (payer !== undefined && codexIncludedUsageBinding(payer) === fact.binding)
      ? { ...snapshot, includedUsageDenied: true }
      : snapshot;
  }

  /** A spending refusal belongs to the verified payer, independent of which
   * login reported it or remains enabled. Only a newer own poll can pay. */
  private veto(payerId: string, fact: CreditVeto) {
    const prior = this.vetoes.get(payerId);
    if (prior && prior.observedAt >= fact.observedAt) return;
    const now = this.now();
    if (now >= this.pruneVetoesAt) {
      // An expired veto can no longer contradict any fresh payer proof.
      for (const [id, old] of this.vetoes) if (!freshPayer(old, now)) this.vetoes.delete(id);
      this.pruneVetoesAt = now + QUOTA_FRESHNESS_TTL_MS;
    }
    this.vetoes.set(payerId, fact);
  }

  observeDepletion(event: HarnessEvent, payerId: string): boolean {
    const profileId = event.credential_profile_id;
    const at = Date.parse(event.ts);
    if (
      !profileId ||
      event.type !== "status" ||
      event.credential_route !== "vendor_native" ||
      event.payload?.["codex_credits_depleted"] !== true ||
      !Number.isFinite(at) ||
      at > this.now() ||
      this.options.currentPayer?.(profileId) !== payerId
    )
      return false;
    const prior = this.depletion.get(profileId);
    const binding = this.bindings.get(profileId);
    const observedAt = new Date(at).toISOString();
    if (
      (prior?.payerId === payerId && prior.observedAt >= observedAt) ||
      (binding?.payerId === payerId && binding.observedAt >= observedAt)
    )
      return false;
    // Keep the payer fence live for a poll already in flight. The complete
    // resource row persists only its consequence, never the payer proof.
    this.depletion.set(profileId, { payerId, observedAt });
    this.veto(payerId, { observedAt, reason: "credits_unavailable" });
    const { resources } = this.projection();
    const row = resources.get(resourceKey({ harness: "codex", profile_id: profileId }));
    if (!row) return false;
    const historical = this.projectBalance(row);
    if (historical === row) return false;
    try {
      writeAccountResourceSnapshot(this.journal, resources, historical);
      return true;
    } catch {
      // The live fence still blocks credit; the durable row is unconfirmed.
      this.options.log?.(`Could not persist the historical Codex balance for ${profileId}.`);
      return false;
    }
  }

  /** Depletion makes the last measured balance historical, not a new amount. */
  projectBalance<T extends AccountResourceObservation>(row: T, proofs?: readonly Payer[]): T {
    const {
      target: { harness, profile_id },
      balances,
    } = row;
    if (
      harness !== "codex" ||
      profile_id === null ||
      balances?.source !== "codex_app_server" ||
      balances.freshness !== "fresh" ||
      balances.value === null ||
      balances.observed_at === null
    )
      return row;
    const depletion = this.depletion.get(profile_id);
    if (!depletion || balances.observed_at > depletion.observedAt) return row;
    const proof = proofs
      ? proofs.find(
          (entry) => entry.profileId === profile_id && entry.observedAt === balances.observed_at,
        )
      : this.bindings.get(profile_id);
    return proof?.payerId === depletion.payerId && proof.observedAt === balances.observed_at
      ? { ...row, balances: { ...balances, freshness: "stale" } }
      : row;
  }

  facts(profileId: string, sharedWith: readonly string[] = []) {
    const { resources, snapshots, resourceCutoffs } = this.projection();
    const row = resources.get(resourceKey({ harness: "codex", profile_id: profileId }));
    const now = this.now();
    const payer = this.read(profileId);
    const account = row && resourceSnapshots([row], resourceCutoffs, now)[0];
    const readings = resourceQuotaSnapshots(
      [...snapshots.values()].filter(
        ({ subject: s }) =>
          s.harness === "codex" &&
          s.credential_route === "vendor_native" &&
          (s.subject_id === profileId || sharedWith.includes(s.subject_id ?? "")),
      ),
      resourceCutoffs,
      now,
      true,
    );
    const veto = payer && this.vetoes.get(payer.payerId);
    return {
      now,
      payer,
      resources: account && this.projectBalance(account),
      snapshots: readings.filter((s) => s.subject.subject_id === profileId),
      shared: readings.filter((s) => s.subject.subject_id !== profileId),
      sharedVeto: payer && veto && veto.observedAt >= payer.observedAt ? veto.reason : undefined,
    };
  }

  record(row: AccountResourceObservation, proofs: readonly Payer[], poll?: QuotaSnapshot): void {
    const { target } = row;
    const profileId = target.profile_id;
    if (target.harness !== "codex" || profileId === null) return;
    const proof = proofs.find(
      (entry) =>
        entry.profileId === profileId &&
        typeof entry.ordinaryUsageAllowed === "boolean" &&
        freshPayer(entry, this.now()),
    );
    const previous = this.bindings.get(profileId);
    if (!proof) {
      // Unknown cannot renew permission or overwrite a known denial. The old
      // denial keeps only its original evidence lifetime on the same payer.
      if (previous) this.bindings.set(profileId, { ...previous, paired: false });
      return;
    }
    if (previous && previous.observedAt > proof.observedAt) return;
    const samePayer = previous !== undefined && previous.payerId === proof.payerId;
    const veto =
      poll?.freshness === "fresh" &&
      namedCodexPoll(poll) === profileId &&
      poll.observed_at === proof.observedAt
        ? creditVeto(row, proof.observedAt)
        : undefined;
    if (veto) this.veto(proof.payerId, veto);
    this.bindings.set(profileId, {
      ...proof,
      paired: Boolean(samePayer && previous.paired) || this.confirm(profileId, proof.payerId),
      revisionScope: samePayer ? previous.revisionScope : randomUUID(),
    });
  }

  /** A managed login can invalidate old consent but cannot establish balance. */
  confirm(profileId: string, payerId: string): boolean {
    // OFF revisions also belong to an incarnation, even if no balance or
    // enabled grant exists. Retire it on observed replacement, before I/O.
    const previous = this.bindings.get(profileId);
    if (previous && previous.payerId !== payerId) this.bindings.delete(profileId);
    const check = this.options.onBinding;
    if (!check) return !this.retirements.has(profileId);
    let grantStoreConfirmed = false;
    try {
      grantStoreConfirmed = check(profileId, payerId, {
        pending: this.retirements.get(profileId)?.pending,
        prepare: (pending) => this.prepareRetirement(profileId, pending),
      });
      if (!grantStoreConfirmed) {
        this.bindings.delete(profileId);
        return false;
      }
      // A grant cannot be minted until both the locked rewrite and the clear
      // are known. If the latter fails, a fresh poll retries the same debt.
      if (this.retirements.has(profileId)) {
        const record: CodexCreditRetirement = { version: 1, profileId, pending: null };
        this.journal.append(CODEX_CREDIT_RETIREMENT, record);
        this.restorePendingRetirement(record);
      }
    } catch {
      this.bindings.delete(profileId);
      this.options.log?.(
        `Could not retire old Codex credit consent for ${profileId}; credit admission is unavailable.` +
          (!grantStoreConfirmed && this.retirements.get(profileId)?.durable === false
            ? " The retirement is not confirmed to survive restart."
            : ""),
      );
      return false;
    }
    return true;
  }

  restorePendingRetirement({ profileId, pending }: CodexCreditRetirement): void {
    if (pending) this.retirements.set(profileId, { pending, durable: true });
    else this.retirements.delete(profileId);
  }

  private prepareRetirement(profileId: string, pending: PendingCreditRetirement): void {
    const previous = this.retirements.get(profileId);
    if (
      previous?.durable &&
      previous.pending.registration === pending.registration &&
      previous.pending.payerId === pending.payerId
    )
      return;
    const row = { pending, durable: false };
    this.retirements.set(profileId, row);
    try {
      this.journal.append<CodexCreditRetirement>(CODEX_CREDIT_RETIREMENT, {
        version: 1,
        profileId,
        pending,
      });
      row.durable = true;
    } catch {
      // Keep the in-process fence, but still let the observer retire the old
      // grants in the independently writable grant store.
    }
  }

  invalidate(target: AccountResourceTarget, removed = false): void {
    if (target.harness !== "codex" || target.profile_id === null) return;
    this.bindings.delete(target.profile_id);
    if (removed) this.includedUsage.delete(target.profile_id);
    this.depletion.delete(target.profile_id);
  }
}

function namedCodexPoll(snapshot: QuotaSnapshot): string | null {
  const { harness, credential_route, subject_id } = snapshot.subject;
  return snapshot.source === "codex_app_server" &&
    harness === "codex" &&
    credential_route === "vendor_native"
    ? subject_id
    : null;
}
