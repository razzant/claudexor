export const CODEX_CREDIT_RETIREMENT = "quota.codex.credit_retirement";

/** A private negative witness, never proof a payer can spend. A null payer
 * means two known payers were observed before the write could settle. */
export type PendingCreditRetirement = { registration: string; payerId: string | null };
export type CodexCreditRetirement = {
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

export function parseCodexCreditRetirement(raw: unknown): CodexCreditRetirement | undefined {
  if (typeof raw !== "object" || raw === null) return;
  const { version, profileId, pending } = raw as Partial<CodexCreditRetirement>;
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
