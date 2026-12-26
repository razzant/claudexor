import {
  AccountResourcesInvalidated,
  POLL_REPEATED_AT,
  UNDATED_LIMIT_RECHECK_MS,
  isReopeningUnknownCooldownId,
  quotaSourceTraits,
  type AccountTarget,
  type QuotaAdmissionSnapshot,
  type QuotaSnapshot,
} from "@claudexor/schema";
import type { CodexCreditBindings } from "./codex-credit-bindings.js";
import type { CredentialBindingScope } from "./credential-generation.js";
import type { EventLedger } from "./store-contracts.js";

export const UNDATED_POLL = "quota.poll.undated";

type Undated = NonNullable<QuotaAdmissionSnapshot["datesNoWeek"]>;
type Denied = (poll: QuotaSnapshot) => boolean;

/** Internal journal adjunct that the weekly order alone reads (INV-135): the row's usage poll of
 * this time, and any before it, dates no week for these requests. Null: that poll gave the figures
 * the journal already has, and dates the week for every request again. It blocks, pays and shows
 * nothing, and an engine that does not know the type skips it. */
export interface UndatedPoll {
  version: 1;
  target: AccountTarget;
  scope: Undated | null;
  observed_at: string;
}

export function parseUndatedPoll(raw: unknown): UndatedPoll | undefined {
  const { scope, ...row } = Object(raw) as Partial<UndatedPoll>;
  const parsed = AccountResourcesInvalidated.safeParse(row);
  return parsed.success && (scope === null || scope === "any_request" || scope === "ordinary_usage")
    ? { ...parsed.data, scope }
    : undefined;
}

/** Undefined for a reading that dates no week anyway: only a registered row's usage poll does. */
function markOf(poll: QuotaSnapshot, scope: Undated | null): UndatedPoll | undefined {
  const { harness, subject_id } = poll.subject;
  const traits = quotaSourceTraits(poll.source);
  if (!subject_id || !traits.vendorAuthenticated || traits.refreshDemandHarness !== harness)
    return undefined;
  const target = { harness, profile_id: subject_id };
  return { version: 1, target, scope, observed_at: poll.observed_at };
}

/** Whether a usage refusal that named no reset was met on this account from `since` on, before
 * this poll asked. When it was met is read back from its fixed recheck, as the order does. */
function answersUndatedRefusal(
  poll: QuotaSnapshot,
  since: string,
  readings: Iterable<QuotaSnapshot>,
): boolean {
  const { harness, credential_route, subject_id } = poll.subject;
  const [from, to] = [Date.parse(since), Date.parse(poll.observed_at)];
  return [...readings].some(
    ({ subject, constraints }) =>
      subject.harness === harness &&
      subject.credential_route === credential_route &&
      subject.subject_id === subject_id &&
      constraints.some(({ id, cooldown_until }) => {
        const met = Date.parse(cooldown_until ?? "") - UNDATED_LIMIT_RECHECK_MS;
        return isReopeningUnknownCooldownId(id) && from <= met && met < to;
      }),
  );
}

const rowKey = ({ harness, profile_id }: AccountTarget) => JSON.stringify([harness, profile_id]);

/** What the order has to hear beside the stored readings: one mark a row, the latest. Storage and
 * admission of the readings themselves do not depend on it. */
export class UndatedPolls {
  private readonly marks = new Map<string, UndatedPoll>();
  /** Rows whose mark the journal does not have yet. */
  private readonly unsaved = new Set<string>();

  constructor(
    private readonly journal: EventLedger,
    private readonly credits: Pick<CodexCreditBindings, "recoveryEvidence">,
    private readonly log?: (line: string) => void,
  ) {}

  set(mark: UndatedPoll): void {
    this.marks.set(rowKey(mark.target), mark);
  }

  delete(row: AccountTarget): void {
    this.marks.delete(rowKey(row));
    this.unsaved.delete(rowKey(row));
  }

  /** The mark that speaks for this poll: one of its own time or later. */
  private covering(poll: QuotaSnapshot): UndatedPoll | undefined {
    const row = markOf(poll, null)?.target;
    const mark = row && this.marks.get(rowKey(row));
    return mark && Date.parse(poll.observed_at) <= Date.parse(mark.observed_at) ? mark : undefined;
  }

  /** For which requests this poll dates no week. Without a mark, a denial of ordinary usage still
   * says so for the poll it came with: nothing since has shown that the usage came back. */
  private scopeOf(poll: QuotaSnapshot, denied?: Denied): Undated | null {
    const mark = this.covering(poll);
    if (mark) return mark.scope;
    return denied?.(poll) ? "ordinary_usage" : null;
  }

  /** While a denial is fresh it blocks by itself, and the row stays a plain reading besides. */
  project(snapshots: readonly QuotaAdmissionSnapshot[], now: number): QuotaAdmissionSnapshot[] {
    const denied = this.credits.recoveryEvidence();
    return snapshots.map((snapshot) => {
      const askedAt = Date.parse(snapshot.observed_at);
      const fresh = snapshot.freshness === "fresh" && askedAt <= now;
      const datesNoWeek = this.scopeOf(snapshot, fresh ? undefined : denied);
      const repeatedAt = this.covering(snapshot)?.observed_at;
      return {
        ...snapshot,
        ...(datesNoWeek ? { datesNoWeek } : {}),
        ...(repeatedAt && Date.parse(repeatedAt) > askedAt
          ? { [POLL_REPEATED_AT]: repeatedAt }
          : {}),
      };
    });
  }

  /** The mark of a denial of ordinary usage that goes to the journal without an admission record. */
  denial(poll: QuotaSnapshot, denied?: Denied): UndatedPoll | undefined {
    return denied?.(poll) && !this.covering(poll) ? markOf(poll, "ordinary_usage") : undefined;
  }

  /** A poll with the figures of the `stored` one renews its time in memory only, so a restart reads
   * the stored one. The order also has to hear of the new one when either dates no week for some
   * request, and when it answers a refusal that named no reset: only a later poll does. */
  noteRepeat(
    poll: QuotaSnapshot,
    stored: QuotaSnapshot,
    readings: Iterable<QuotaSnapshot>,
    denied?: Denied,
  ): void {
    if (this.covering(poll)) return;
    const mark = markOf(poll, denied?.(poll) ? "ordinary_usage" : null);
    const since = this.covering(stored)?.observed_at ?? stored.observed_at;
    if (
      mark &&
      (mark.scope || this.scopeOf(stored, denied) || answersUndatedRefusal(poll, since, readings))
    )
      this.save([mark]);
  }

  /** A login may have changed whose week the stored polls of these rows show, so they date none
   * until the next poll. */
  noteLogin(login: NonNullable<CredentialBindingScope>, stored: Iterable<QuotaSnapshot>): void {
    this.save(
      [...stored].flatMap((poll) => {
        const mark = markOf(poll, "any_request");
        const { harness, profile_id } = mark?.target ?? {};
        return mark &&
          harness === login.harnessId &&
          (login.profileId ?? profile_id) === profile_id &&
          this.scopeOf(poll) !== "any_request"
          ? [mark]
          : [];
      }),
    );
  }

  /** Hold these marks, and write them with those the journal did not take before. A failed write
   * is logged, not thrown: whatever called still has to finish, and the next call tries again. */
  save(marks: readonly UndatedPoll[] = []): void {
    for (const mark of marks) {
      this.set(mark);
      this.unsaved.add(rowKey(mark.target));
    }
    const due = [...this.unsaved].map((row) => this.marks.get(row)!);
    if (due.length === 0) return;
    try {
      this.journal.appendBatch(due.map((payload) => ({ type: UNDATED_POLL, payload })));
      this.unsaved.clear();
    } catch {
      this.log?.("Could not save what the weekly order must know after a restart; will retry.");
    }
  }
}
