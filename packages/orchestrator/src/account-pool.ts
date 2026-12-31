import {
  parseModelContextSelectorForHarness,
  quotaConstraintAppliesToRequestKind,
  quotaWindowFreshness,
  type ProfileOrder,
  type QuotaRefusalBasis,
  type QuotaRequestKind,
} from "@claudexor/schema";
import type {
  CredentialProfile,
  ModelSubstitutionObservation,
  PreProgressRefusalObservation,
  QuotaSnapshot,
} from "@claudexor/schema";
import { quotaConstraintAppliesToModel } from "@claudexor/budget";
import {
  liveSoftObservationMarks,
  type SoftObservationRecord,
} from "./account-observations-ordering.js";
import { AccountRules, compareAccountOrder, type AccountOrderKey } from "./account-policy.js";
import { quotaRefusalBasis, quotaRefusalResetsAt } from "./quota-refusal-scope.js";
import { ordersByWeeklyReset, weeklyResetAt } from "./weekly-reset-order.js";

/**
 * Quota-aware ACCOUNT POOL of the unified account model (INV-135 rewrite,
 * owner decisions D-U1 + K.5): with no explicit pin and no thread binding, an
 * unpinned run routes to the best enabled+ready account row of its harness.
 *
 * Ranking (D3 freshness preserved — stale quota never authorizes routing):
 *   1. rows with FRESH model-applicable quota evidence and headroom below the
 *      exhaustion bound, by known headroom DESCENDING;
 *   2. rows with unknown/stale quota (eligible, but never ranked as known
 *      headroom);
 *   3. exhausted rows (fresh evidence at/over the policy threshold) — never
 *      selected; they only count toward "the pool is exhausted".
 * Ties break deterministically by profile id (ascending).
 *
 * One key precedes that order among the SELECTABLE rows (1 and 2): a row with a
 * live mark for the requested model ranks after every other selectable row,
 * oldest mark first (a row's newest mark counts), so a fully marked pool takes
 * turns instead of re-picking its top-headroom row. Two observations mark a
 * row: a model-substitution observation — it recently answered this model's
 * request with a different model (model operations only) — and a pre-progress
 * refusal observation — its started session recently refused this model's
 * request before any progress (#363, Agent Runs). A mark never excludes a row
 * and never makes a pool exhausted.
 *
 * Among rows that are otherwise equal with UNKNOWN headroom, the row that most
 * recently served this requested model ranks first (durable last-served facts,
 * INV-135), before the profile-id tie-break. It never outranks known headroom,
 * a mark, a cooldown or a pin, and a row with no service history keeps id order.
 *
 * `order: weekly_reset_first` (opt-in, INV-135) puts one key before that ranking
 * for the rows without a mark: the soonest weekly reset goes first and undated
 * rows follow; equal dates and undated rows keep the ranking above. Its one
 * exception to D3 is the date: a usage poll that has aged may still name when a
 * started week ends (weekly-reset-order.ts); the row keeps `unknown` headroom.
 * Marked rows keep their turns. Exhausted rows get no date and keep their
 * places, so the choice of a spent account for native credits does not depend
 * on the setting.
 *
 * The owner's rules for single accounts come from `AccountRules`: a `manual` row
 * and one skipped for paid extra usage are not ranked at all; a row at its weekly
 * reserve, or whose week no current reading shows, counts as exhausted; a `reserve`
 * row follows every ordinary one; and under `prioritize_expiring_bonus` the expiry
 * of a bonus reset is a date like the week's end. Rows on one proven allowance are one
 * capacity: one rule and their common readings judge them, so a limit met on one
 * exhausts them all. They stay separate rows because a login's readiness and its
 * credit consent are its own: when one cannot serve, a ready one still can.
 *
 * The pool contains SUBSCRIPTION-kind rows only: an api_key row is a paid
 * route and is never silently selected (INV-061); it remains an explicit pin
 * target. Pool exhaustion is the typed `credential_pool_exhausted` terminal
 * (owner Q3=A); the paid API-key ROUTE serves it only under the EXPLICIT
 * api_key preference — never silently under auto.
 */

export type PoolQuotaVerdict =
  | { kind: "fresh_headroom"; headroom: number }
  | { kind: "unknown" }
  | {
      kind: "exhausted";
      resets_at: string | null;
      basis: QuotaRefusalBasis;
      /** A usage refusal with no reopening time (#558): no instant heals this row. */
      reopening?: "unknown";
      /** Its weekly reserve cannot be checked now: only a later reading reopens it. */
      weeklyUsage?: "unknown";
    };

export interface PoolCandidate {
  profile: CredentialProfile;
  verdict: PoolQuotaVerdict;
  /** When a selectable row's week ends (epoch ms, null without a known end).
   * Present only under `order: weekly_reset_first`. */
  weeklyReset?: number | null;
  /** When its bonus reset expires, null without one. Present on a selectable row
   * only under `prioritize_expiring_bonus`. */
  bonusExpiresAt?: string | null;
}

/** Durable last-served facts, read once per ranking (higher = more recent). */
export interface LastServiceReader {
  orders(
    harnessId: string,
    model: string | null,
    profiles: readonly CredentialProfile[],
  ): ReadonlyMap<string, number>;
}

/** Disabled subscriptions retain their saved weekly reserve until removed. */
export function registeredSubscriptions(
  registry: readonly CredentialProfile[],
  harnessId: string,
): CredentialProfile[] {
  return registry.filter(
    (profile) => profile.harness_id === harnessId && profile.credential_kind !== "api_key",
  );
}

/** The subscription-kind enabled rows of one harness (the static pool). */
export function accountPoolRows(
  registry: readonly CredentialProfile[],
  harnessId: string,
): CredentialProfile[] {
  return registeredSubscriptions(registry, harnessId).filter((profile) => profile.enabled);
}

/** Worst-window FRESH model-applicable headroom for one subject, or null when
 * no fresh applicable evidence exists (unknown/stale — D3: display-only). Each
 * window's freshness is judged at the decision instant (#457); a `context/`
 * selector's windows are those of the expansion it sends. */
function freshModelHeadroom(
  snapshots: readonly QuotaSnapshot[],
  harnessId: string,
  profileId: string,
  model: string | null | undefined,
  requestKind: QuotaRequestKind | undefined,
  now: number,
): number | null {
  let worst: number | null = null;
  const sent = parseModelContextSelectorForHarness(harnessId, model)?.nativeId ?? model;
  for (const snapshot of snapshots) {
    if (snapshot.subject.harness !== harnessId) continue;
    if ((snapshot.subject.subject_id ?? null) !== profileId) continue;
    for (const constraint of snapshot.constraints) {
      if (quotaWindowFreshness(snapshot, constraint, now) !== "fresh") continue;
      if (!quotaConstraintAppliesToRequestKind(constraint, requestKind)) continue;
      if (!quotaConstraintAppliesToModel(constraint, sent)) continue;
      if (constraint.used_ratio === null) continue;
      const headroom = 1 - constraint.used_ratio;
      if (worst === null || headroom < worst) worst = headroom;
    }
  }
  return worst;
}

/**
 * Rank one harness's READY pool rows per the unified-model comparator. Rows
 * outside `readyProfileIds` are excluded entirely (not ready ≠ exhausted).
 */
export function rankAccountPool(args: {
  registry: readonly CredentialProfile[];
  harnessId: string;
  snapshots: readonly QuotaSnapshot[];
  readyProfileIds: ReadonlySet<string>;
  excludedProfileIds?: ReadonlySet<string>;
  headroomThreshold: number;
  model?: string | null;
  requestKind?: QuotaRequestKind;
  /** Live unified soft observations (refusals, substitutions, server failures). */
  observations?: readonly SoftObservationRecord[];
  /** Known profile_id -> verified full accountFingerprint map for alias sharing. */
  fingerprints?: ReadonlyMap<string, string>;
  /** Live model-substitution observations; only this harness and model apply. */
  substitutions?: readonly ModelSubstitutionObservation[];
  /** Live pre-progress refusal observations; only this harness and model apply. */
  refusals?: readonly PreProgressRefusalObservation[];
  /** Durable last-served facts for the final unknown-headroom tie-break. */
  lastService?: LastServiceReader | null;
  /** The harness's opt-in account order; absent keeps the default ranking. */
  order?: ProfileOrder;
  /** The owner's rules for these accounts; absent = none saved and no facts. */
  rules?: AccountRules;
  noteQuotaBlock?: (cause: "quota" | "unavailable") => void;
}): PoolCandidate[] {
  const now = Date.now();
  const rules = args.rules ?? new AccountRules(args);
  const marks = liveSoftObservationMarks({
    observations: args.observations,
    refusals: args.refusals,
    substitutions: args.substitutions,
    harnessId: args.harnessId,
    model: args.model,
    now,
    fingerprints: args.fingerprints,
  });
  const byWeek = ordersByWeeklyReset(args.order, args.harnessId);
  const candidates: PoolCandidate[] = [];
  for (const profile of accountPoolRows(args.registry, args.harnessId)) {
    if (args.excludedProfileIds?.has(profile.profile_id)) continue;
    if (!args.readyProfileIds.has(profile.profile_id)) continue;
    const rule = rules.of(profile.profile_id);
    if (rule.excluded) continue;
    // A4 cooldown reader: a row under an OBSERVED live block (reactive
    // vendor-limit cooldown or spent window, stale-but-live included) ranks
    // exhausted with its earliest known release instant — selecting it would
    // burn an attempt to rediscover the limit the registry already holds. The
    // block is read route-scoped (the row's own credential kind), so an
    // api-key sibling's window can never cool a subscription row. Its basis
    // separates the owner's reserve from provider exhaustion (#318).
    const { breach, block, readings } = rules.limits({ ...args, profile, now });
    const refusal = quotaRefusalBasis(breach, block);
    if (refusal) {
      // Unknown reopening means no reset instant, not no observed block. A week
      // that no reading shows is no observed block either.
      const unread = breach?.used_ratio === null;
      args.noteQuotaBlock?.(block?.reopening === "unknown" || unread ? "unavailable" : "quota");
      candidates.push({
        profile,
        verdict: {
          kind: "exhausted",
          resets_at: quotaRefusalResetsAt(breach, block),
          basis: refusal.basis,
          ...(block?.reopening ? { reopening: block.reopening } : {}),
          ...(unread ? { weeklyUsage: "unknown" as const } : {}),
        },
      });
      continue;
    }
    const headroom = freshModelHeadroom(
      readings,
      args.harnessId,
      profile.profile_id,
      args.model,
      args.requestKind,
      now,
    );
    candidates.push({
      profile,
      verdict: headroom === null ? { kind: "unknown" } : { kind: "fresh_headroom", headroom },
      ...(byWeek
        ? { weeklyReset: weeklyResetAt({ ...args, snapshots: readings, profile, now }) }
        : {}),
      ...(rules.bonusFirst ? { bonusExpiresAt: rule.bonusExpiresAt } : {}),
    });
  }
  const unknown = candidates.filter((candidate) => candidate.verdict.kind === "unknown");
  const served =
    unknown.length > 1 && args.lastService
      ? args.lastService.orders(
          args.harnessId,
          args.model ?? null,
          unknown.map((candidate) => candidate.profile),
        )
      : new Map<string, number>();
  const rankOf = (verdict: PoolQuotaVerdict): number =>
    verdict.kind === "fresh_headroom" ? 0 : verdict.kind === "unknown" ? 1 : 2;
  // Exhausted rows keep their place at the end whatever their mark says, and marked
  // rows take turns by age instead of by date.
  const orderOf = ({ profile, verdict, weeklyReset }: PoolCandidate): AccountOrderKey => {
    const id = profile.profile_id;
    const last = verdict.kind === "exhausted";
    const marked = !last && marks.isMarked(id);
    return {
      last,
      reserve: rules.of(id).role === "reserve",
      marked,
      deadline: last || marked ? null : rules.deadline(id, weeklyReset, now),
    };
  };
  const orders = new Map(candidates.map((candidate) => [candidate, orderOf(candidate)]));
  return candidates.sort((a, b) => {
    const order = orders.get(a)!;
    const byOrder = compareAccountOrder(order, orders.get(b)!);
    if (byOrder !== 0) return byOrder;
    if (order.marked) {
      const byAge = marks.markedAt(a.profile.profile_id)! - marks.markedAt(b.profile.profile_id)!;
      if (byAge !== 0) return byAge;
    }
    const byRank = rankOf(a.verdict) - rankOf(b.verdict);
    if (byRank !== 0) return byRank;
    if (a.verdict.kind === "fresh_headroom" && b.verdict.kind === "fresh_headroom") {
      const byHeadroom = b.verdict.headroom - a.verdict.headroom;
      if (byHeadroom !== 0) return byHeadroom;
    }
    if (a.verdict.kind === "unknown" && b.verdict.kind === "unknown") {
      const byService =
        (served.get(b.profile.profile_id) ?? 0) - (served.get(a.profile.profile_id) ?? 0);
      if (byService !== 0) return byService;
    }
    return a.profile.profile_id < b.profile.profile_id
      ? -1
      : a.profile.profile_id > b.profile.profile_id
        ? 1
        : 0;
  });
}

export type PoolSelection =
  | { outcome: "selected"; candidate: PoolCandidate }
  | {
      /** Every ready row is exhausted, or nothing is ready at all: the run
       * terminalizes on the typed `credential_pool_exhausted` refusal (Q3=A)
       * unless the EXPLICIT api_key preference opts into the paid route. */
      outcome: "exhausted" | "empty";
      /** Earliest known window reset among exhausted rows, when any. */
      resets_at: string | null;
      /** Every exhausted row stopped only at the owner's saved reserve. */
      reserveOnly?: boolean;
      /** A row the vendor refused with no reopening time (#558): no reset is known. */
      reopening?: "unknown";
    };

/** Select the unpinned-run account from the pool (or report why not). A withheld $0 Ask
 * names the rows its own vendor proof entitles (account-resolution.ts): the first selectable
 * one in this order goes ahead of rows whose entitlement is unknown. With none, the ranked
 * choice stands and that Ask's ledger refuses it as before; an exhausted row is never chosen. */
export function selectFromAccountPool(
  args: Parameters<typeof rankAccountPool>[0] & { entitledProfileIds?: ReadonlySet<string> },
): PoolSelection {
  const ranked = rankAccountPool(args);
  const selectable = ranked.filter((candidate) => candidate.verdict.kind !== "exhausted");
  const entitled = args.entitledProfileIds;
  const chosen =
    selectable.find((candidate) => entitled?.has(candidate.profile.profile_id)) ?? selectable[0];
  if (chosen) return { outcome: "selected", candidate: chosen };
  if (ranked.length === 0) return { outcome: "empty", resets_at: null };
  let resetsAt: string | null = null;
  let reserveOnly = true;
  let reopeningUnknown = false;
  let weekUnknown = false;
  for (const candidate of ranked) {
    if (candidate.verdict.kind !== "exhausted") continue;
    if (candidate.verdict.basis !== "owner_reserve") reserveOnly = false;
    // A full reserve rules out reopening, but cannot erase evidence of a spent window.
    if (args.rules?.of(candidate.profile.profile_id).weeklyKeepPercent === 100) continue;
    if (candidate.verdict.reopening === "unknown") reopeningUnknown = true;
    if (candidate.verdict.weeklyUsage === "unknown") weekUnknown = true;
    if (candidate.verdict.resets_at === null) continue;
    if (resetsAt === null || candidate.verdict.resets_at < resetsAt) {
      resetsAt = candidate.verdict.resets_at;
    }
  }
  // As in the pool terminal's fold: one member with no known reopening dates nothing.
  return reopeningUnknown
    ? { outcome: "exhausted", resets_at: null, reserveOnly, reopening: "unknown" }
    : { outcome: "exhausted", resets_at: weekUnknown ? null : resetsAt, reserveOnly };
}
