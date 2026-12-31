import {
  POLL_REPEATED_AT,
  UNDATED_LIMIT_RECHECK_MS,
  isReopeningUnknownCooldownId,
  parseModelContextSelectorForHarness,
  quotaConstraintAppliesToRequestKind,
  quotaRefreshDemandHarnesses,
  quotaSourceTraits,
  type CredentialProfile,
  type ProfileOrder,
  type QuotaAdmissionSnapshot,
  type QuotaConstraint,
  type QuotaRequestKind,
  type QuotaSnapshot,
} from "@claudexor/schema";
import { quotaConstraintAppliesToModel } from "@claudexor/budget";

/** A window is weekly by the length its source declares, never by its id, its
 * label or the account's plan. */
export const WEEK_SECONDS = 604_800;

/** Whether a window governs this request: its kind, and the model a `context/`
 * selector really sends. */
export function windowGoverns(
  harnessId: string,
  model: string | null | undefined,
  requestKind: QuotaRequestKind | undefined,
): (window: QuotaConstraint) => boolean {
  const sent = parseModelContextSelectorForHarness(harnessId, model)?.nativeId ?? model;
  return (window) =>
    quotaConstraintAppliesToRequestKind(window, requestKind) &&
    quotaConstraintAppliesToModel(window, sent);
}

/** An account's own subscription readings and the latest full usage poll among
 * them. `askedAt` is when that poll was last asked: after a restart the reading
 * can be of an earlier poll that the latest one only repeated. */
export function usageReadings(
  snapshots: readonly QuotaAdmissionSnapshot[],
  profile: Pick<CredentialProfile, "harness_id" | "profile_id">,
): { own: QuotaAdmissionSnapshot[]; poll: QuotaAdmissionSnapshot | undefined; askedAt: number } {
  const own = snapshots.filter(
    ({ subject }) =>
      subject.harness === profile.harness_id &&
      (subject.subject_id ?? null) === profile.profile_id &&
      subject.credential_route === "vendor_native",
  );
  const [poll] = own
    .filter(({ source }) => {
      const traits = quotaSourceTraits(source);
      return traits.vendorAuthenticated && traits.refreshDemandHarness === profile.harness_id;
    })
    .sort((a, b) => Date.parse(b.observed_at) - Date.parse(a.observed_at));
  const askedAt = poll ? Date.parse(poll[POLL_REPEATED_AT] ?? poll.observed_at) : -Infinity;
  return { own, poll, askedAt };
}

/** A preceding login cannot describe this week's balance. A denial of
 * ordinary usage leaves only the independent image allowance in scope. */
export function pollAppliesToWeek(poll: QuotaAdmissionSnapshot, kind?: QuotaRequestKind) {
  return (
    poll.freshness !== "unknown" &&
    poll.datesNoWeek !== "any_request" &&
    (poll.datesNoWeek !== "ordinary_usage" || kind === "image")
  );
}

/** Whether this order says anything about this harness's accounts. Without a
 * usage poll nothing dates a week, so a hand-written setting changes nothing. */
export function ordersByWeeklyReset(order: ProfileOrder | undefined, harnessId: string): boolean {
  return (
    order === "weekly_reset_first" &&
    quotaRefreshDemandHarnesses().some((harness) => harness === harnessId)
  );
}

/**
 * The one date `profile_policy.order: weekly_reset_first` compares (INV-135):
 * the soonest reset still ahead, in epoch milliseconds, among the started
 * weekly windows that govern this request on this account; null without one.
 *
 * Only the account's latest full usage poll gives it. What a run reports on the
 * way (a stream event, a Codex rollout, the Claude statusline) is stamped when
 * it arrives, seconds after the vendor counted the window from its own clock,
 * so there a week nobody has used looks started.
 *
 * A date only orders accounts the caller already found eligible.
 */
export function weeklyResetAt(args: {
  snapshots: readonly QuotaAdmissionSnapshot[];
  profile: Pick<CredentialProfile, "harness_id" | "profile_id">;
  headroomThreshold: number;
  model?: string | null;
  requestKind?: QuotaRequestKind;
  now: number;
}): number | null {
  const { now } = args;
  const governs = windowGoverns(args.profile.harness_id, args.model, args.requestKind);
  const { own, poll, askedAt } = usageReadings(args.snapshots, args.profile);
  if (!poll) return null;
  // Without a known reset a window has not been shown to reset; it dates nothing itself.
  const openWindows = (reading: QuotaSnapshot) =>
    reading.constraints.flatMap((window) => {
      const resetsAt = window.resets_at ? Date.parse(window.resets_at) : Number.NaN;
      return window.used_ratio !== null && !(resetsAt <= now) && governs(window)
        ? [{ resetsAt, used: window.used_ratio, seconds: window.window_seconds }]
        : [];
    });
  // INV-135's exception to D3, in one place. A poll that has only aged still dates the week:
  // the end of a started week does not move. It dates nothing when its registry says it dates
  // none for this request (`datesNoWeek`), when it, or a run since, showed a window at the
  // owner's reserve that has not reset (usage only grows inside a window), or when the vendor
  // has since refused usage without naming a reset (#558): only a later poll answers that.
  if (
    !pollAppliesToWeek(poll, args.requestKind) ||
    own.some(
      (reading) =>
        (reading === poll || Date.parse(reading.observed_at) > askedAt) &&
        openWindows(reading).some(({ used }) => used >= args.headroomThreshold),
    ) ||
    own.some(({ constraints }) =>
      constraints.some(
        (refusal) =>
          isReopeningUnknownCooldownId(refusal.id) &&
          governs(refusal) &&
          !(refusedAt(refusal) < askedAt),
      ),
    )
  )
    return null;
  const weeks = openWindows(poll).filter(
    ({ resetsAt, seconds }) => seconds === WEEK_SECONDS && weekHasStarted(resetsAt, askedAt),
  );
  return weeks.length > 0 ? Math.min(...weeks.map(({ resetsAt }) => resetsAt)) : null;
}

/** Every poll (Codex, Claude, Antigravity) stamps `observed_at` before it asks, so "a week from
 * now", the answer for an unused account (#343), is not under seven days away. A vendor that
 * names whole seconds dropped the rest of its own, so the poll's is dropped too for this test. */
function weekHasStarted(resetsAt: number, askedAt: number): boolean {
  const asked = resetsAt % 1000 === 0 ? Math.floor(askedAt / 1000) * 1000 : askedAt;
  return resetsAt - asked < WEEK_SECONDS * 1000;
}

/** When an undated refusal was met, read back from its own fixed recheck. Its record's
 * `observed_at` does not say: a run's later usage reading shares the record and moves it on. */
function refusedAt(refusal: QuotaConstraint): number {
  return Date.parse(refusal.cooldown_until ?? "") - UNDATED_LIMIT_RECHECK_MS;
}

/** Soonest reset first; an account without a date follows every dated one. 0 =
 * the same instant, or no date on either side: the caller's own order decides. */
export function compareWeeklyResets(a: number | null, b: number | null): number {
  if (a === b) return 0;
  if (a === null) return 1;
  if (b === null) return -1;
  return a - b;
}

/** What the selection event says about an opted-in pick: the date its week ends
 * by, or null without one. The default order adds nothing to the event. */
export function weeklyResetDisclosure(weeklyReset: number | null | undefined): {
  weekly_resets_at?: string | null;
} {
  if (weeklyReset === undefined) return {};
  return { weekly_resets_at: weeklyReset === null ? null : new Date(weeklyReset).toISOString() };
}
