import type { EventLedger } from "./store-contracts.js";
export const CLAUDE_CREDIT_RETIREMENT = "quota.claude.credit_retirement";
export const CODEX_CREDIT_RETIREMENT = "quota.codex.credit_retirement";

/** A private negative witness, never proof a payer can spend. A null payer
 * means two known payers were observed before the write could settle. */
export type PendingCreditRetirement = { registration: string; payerId: string | null };
export type CreditRetirementRecord = {
  version: 1;
  profileId: string;
  pending: PendingCreditRetirement | null;
};

export type CreditRetirement = {
  pending: PendingCreditRetirement | undefined;
  prepare: (pending: PendingCreditRetirement) => void;
};

function isDigest(value: unknown): value is string {
  return typeof value === "string" && /^sha256:[a-f0-9]{64}$/.test(value);
}

export function parseCreditRetirement(raw: unknown): CreditRetirementRecord | undefined {
  if (typeof raw !== "object" || raw === null) return;
  const { version, profileId, pending } = raw as Partial<CreditRetirementRecord>;
  if (version !== 1 || typeof profileId !== "string" || !profileId) return;
  if (pending === null) return { version, profileId, pending };
  if (
    pending &&
    isDigest(pending.registration) &&
    (pending.payerId === null || isDigest(pending.payerId))
  ) {
    return {
      version,
      profileId,
      pending: { registration: pending.registration, payerId: pending.payerId },
    };
  }
}

export type CreditBindingObserver = (
  profileId: string,
  payerId: string,
  retirement?: CreditRetirement,
) => boolean;

/** Both native transports share retirement, including the negative journal
 * witness which prevents a failed grant-file write from resurrecting A
 * after the daemon saw B. No positive authority survives restart. */
export class CreditRetirements {
  private readonly retirements = new Map<
    string,
    { pending: PendingCreditRetirement; durable: boolean }
  >();

  constructor(
    private readonly event: typeof CODEX_CREDIT_RETIREMENT | typeof CLAUDE_CREDIT_RETIREMENT,
    private readonly journal: EventLedger,
    private readonly check?: CreditBindingObserver,
    private readonly log?: (line: string) => void,
  ) {}

  pending(profileId: string) {
    return this.retirements.has(profileId);
  }

  confirm(profileId: string, payerId: string): boolean {
    const check = this.check;
    if (!check) return !this.retirements.has(profileId);
    let grantStoreConfirmed = false;
    try {
      grantStoreConfirmed = check(profileId, payerId, {
        pending: this.retirements.get(profileId)?.pending,
        prepare: (pending) => this.prepareRetirement(profileId, pending),
      });
      if (!grantStoreConfirmed) {
        return false;
      }
      // A grant cannot be minted until both the locked rewrite and the clear
      // are known. If the latter fails, a fresh poll retries the same debt.
      if (this.retirements.has(profileId)) {
        const record: CreditRetirementRecord = { version: 1, profileId, pending: null };
        this.journal.append(this.event, record);
        this.restorePendingRetirement(record);
      }
    } catch {
      this.log?.(
        `Could not retire old ${this.event === CODEX_CREDIT_RETIREMENT ? "Codex" : "Claude"} credit consent for ${profileId}; credit admission is unavailable.` +
          (!grantStoreConfirmed && this.retirements.get(profileId)?.durable === false
            ? " The retirement is not confirmed to survive restart."
            : ""),
      );
      return false;
    }
    return true;
  }

  restorePendingRetirement({ profileId, pending }: CreditRetirementRecord): void {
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
      this.journal.append<CreditRetirementRecord>(this.event, {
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
}
